//! Formatting the code of a file with the formatter program of its
//! language.
//!
//! The app does not install a formatter. The user installs one, and
//! [`detect`] finds it in the same places a language server is looked for
//! in (see `lsp/servers.rs`). The languages are the families of
//! [`Family`]: C and C++ (`clang-format`), Rust (`rustfmt`), Go (`gofmt`),
//! TypeScript and JavaScript (`prettier`), Python (`ruff` and `black`), and
//! Svelte (`prettier`, with the plugin for Svelte that the rules of the
//! project name).
//!
//! How a file is formatted ([`Formatters::format`]):
//!   - The interface sends the text of the file as it is in the editor,
//!     which can have changes that are not saved. Nothing is read from the
//!     file on disk and nothing is written to it.
//!   - The formatter program is started in the folder of the file, gets
//!     the text on its standard input, and prints the formatted text.
//!     Started there, it finds the rules of the project by itself, such as
//!     `.clang-format` or `.prettierrc`.
//!   - The answer is the lines that differ between the two texts
//!     ([`Hunk`]), so that the editor changes only those lines.
//!
//! Which thread. Everything here starts a program and waits for it, so it
//! is called on a background thread (see `ui/src-tauri/src/format.rs`).
//! One run ends after [`FORMAT_LIMIT`] at the latest.

use crate::env::ShellEnv;
use crate::error::{AppError, Result};
use crate::lsp::{extra_folders, first_line, program_in, quiet, Family};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long one run of a formatter may take. A formatter that is still
/// running then is ended, and the file is left as it is.
///
/// Measured on made-up files of just under 2 MiB, which is the largest
/// file the editor formats: `ruff` 0.07 s, `gofmt` 0.17 s, `rustfmt`
/// 0.28 s, `clang-format` 1.1 s and `prettier` 1.5 s. The limit is about
/// three times the slowest of those. `black` needs 28 s for such a file
/// and is ended by the limit for Python files above about 350 KB.
/// `prettier` needs more time for a Svelte file: 2.6 s for one of 0.9 MB,
/// and 5.1 s for one of 1.9 MB, which is over the limit.
pub const FORMAT_LIMIT: Duration = Duration::from_secs(5);

/// How a formatter is asked for its version.
enum Probe {
    /// The program is started with these arguments.
    Own(&'static [&'static str]),
    /// A program of this name in the same folder is started with these
    /// arguments. `gofmt` cannot print a version, and `go` is installed
    /// beside it.
    Beside(&'static str, &'static [&'static str]),
}

/// One program the app can use as the formatter of a family.
struct Candidate {
    name: &'static str,
    probe: Probe,
    /// True when the program can format some lines of a file and leave
    /// the other lines as they are.
    ranges: bool,
}

/// The formatters of each family. When several are installed, the user
/// picks one in the settings, and the first one is used until then.
fn candidates(family: Family) -> &'static [Candidate] {
    match family {
        Family::Cpp => &[Candidate {
            name: "clang-format",
            probe: Probe::Own(&["--version"]),
            ranges: true,
        }],
        Family::Rust => &[Candidate {
            name: "rustfmt",
            probe: Probe::Own(&["--version"]),
            ranges: false,
        }],
        Family::Go => &[Candidate {
            name: "gofmt",
            probe: Probe::Beside("go", &["version"]),
            ranges: false,
        }],
        Family::Script => &[Candidate {
            name: "prettier",
            probe: Probe::Own(&["--version"]),
            ranges: true,
        }],
        Family::Python => &[
            Candidate {
                name: "ruff",
                probe: Probe::Own(&["--version"]),
                ranges: true,
            },
            Candidate {
                name: "black",
                probe: Probe::Own(&["--version"]),
                ranges: true,
            },
        ],
        // Asked for some lines of a Svelte file, Prettier replaces the
        // code between the `<script>` tags with a placeholder of its own
        // and reports no error. So it always formats the whole file.
        Family::Svelte => &[Candidate {
            name: "prettier",
            probe: Probe::Own(&["--version"]),
            ranges: false,
        }],
    }
}

/// A formatter that is installed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// The name of the formatter, such as `clang-format`.
    pub name: &'static str,
    /// The full path of the program.
    pub program: PathBuf,
    /// What the program printed as its version, cut to its first line.
    /// `None` for a program that cannot be asked.
    pub version: Option<String>,
    /// True when the program can format some lines of a file and leave
    /// the other lines as they are.
    pub ranges: bool,
}

/// The formatters of one family of languages, for the settings.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyFormatters {
    pub family: Family,
    /// The name of the languages, as the settings show it.
    pub label: &'static str,
    /// The endings of the names of the files of the family, in small
    /// letters and without the dot, such as `go`.
    pub endings: Vec<&'static str>,
    /// The formatters of the family that are installed, in the order of
    /// [`candidates`]. Empty when none is installed.
    pub formatters: Vec<Found>,
}

/// `candidate` as an installed formatter, if `program` answers when it is
/// asked for its version. `rustup` puts a program named `rustfmt` on the
/// `PATH` also when the real one is not installed, and that program only
/// prints an error.
fn checked(
    candidate: &Candidate,
    program: PathBuf,
    env: &ShellEnv,
) -> Option<Found> {
    let version = match candidate.probe {
        Probe::Own(args) => Some(first_line(&program, args, env)?),
        // The other program can be missing while the formatter works, so
        // the formatter is used without a version then.
        Probe::Beside(name, args) => program
            .parent()
            .and_then(|folder| program_in(folder, name, env))
            .and_then(|beside| first_line(&beside, args, env)),
    };
    Some(Found {
        name: candidate.name,
        program,
        version,
        ranges: candidate.ranges,
    })
}

/// The formatters of every family that are installed. `root` is the
/// folder of the workspace and `env` the environment of the user's login
/// shell. A program is looked for first where a project of the workspace
/// keeps its own tools, such as `node_modules/.bin`, and then in the
/// folders of the `PATH`.
///
/// It starts each program that is found once, so it belongs on a
/// background thread.
pub fn detect(root: &Path, env: &ShellEnv) -> Vec<FamilyFormatters> {
    Family::ALL
        .into_iter()
        .map(|family| {
            let extra = extra_folders(family, root, env);
            let formatters = candidates(family)
                .iter()
                .filter_map(|candidate| {
                    let programs = extra
                        .iter()
                        .filter_map(|folder| {
                            program_in(folder, candidate.name, env)
                        })
                        .chain(env.find_program(candidate.name));
                    programs
                        .into_iter()
                        .find_map(|program| checked(candidate, program, env))
                })
                .collect();
            FamilyFormatters {
                family,
                label: family.label(),
                endings: family.endings(),
                formatters,
            }
        })
        .collect()
}

/// Lines of a text that a formatter changed: at position `at` of the
/// lines of the text that was sent, counted from 0, `removed` lines are
/// replaced with the lines `added`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    pub at: usize,
    pub removed: usize,
    pub added: Vec<String>,
}

/// What a formatter did to a text.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Formatted {
    /// The name of the formatter that ran.
    pub formatter: &'static str,
    /// The lines that differ, in the order they are in the text. Empty
    /// when the formatter changed nothing.
    pub hunks: Vec<Hunk>,
    /// True when only some lines were to be formatted and the whole text
    /// was formatted instead, because the formatter cannot format a part
    /// of a file.
    pub whole: bool,
}

/// The formatters of the folder that is open in a window. They are looked
/// for when they are first asked for, and remembered.
pub struct Formatters {
    root: PathBuf,
    found: Mutex<Option<Vec<FamilyFormatters>>>,
}

impl Formatters {
    pub fn new(root: &Path) -> Formatters {
        Formatters {
            root: root.to_path_buf(),
            found: Mutex::new(None),
        }
    }

    /// The installed formatters of every family. The first call looks for
    /// them, which starts each program that is found once. A call that
    /// comes meanwhile waits for that one and gets the same answer.
    pub fn status(&self, env: &ShellEnv) -> Vec<FamilyFormatters> {
        let mut found = self.found.lock().expect("the lock is not poisoned");
        found.get_or_insert_with(|| detect(&self.root, env)).clone()
    }

    /// Formats `text`, which is the text of the file at the path `rel`
    /// inside the workspace as the editor has it.
    ///   - `lines` is the first and the last line to format, counted from
    ///     1, or `None` for the whole text. A formatter that cannot format
    ///     a part of a file formats the whole text, and the answer says so
    ///     (`Formatted::whole`).
    ///   - `choice` is the name of the formatter the user picked for the
    ///     family of the file. Without one, and when that formatter is not
    ///     installed, the first installed formatter of the family is used.
    ///
    /// The error says why the text was not formatted: no formatter is
    /// installed, the formatter printed an error (its first line is the
    /// message), or it ran longer than [`FORMAT_LIMIT`].
    pub fn format(
        &self,
        env: &ShellEnv,
        rel: &str,
        text: &str,
        lines: Option<(usize, usize)>,
        choice: Option<&str>,
    ) -> Result<Formatted> {
        let Some((family, _)) = Family::of(rel) else {
            return Err(AppError::new(
                "no_formatter",
                "There is no formatter for this kind of file.",
            ));
        };
        let installed = self
            .status(env)
            .into_iter()
            .find(|one| one.family == family)
            .map(|one| one.formatters)
            .unwrap_or_default();
        let picked = installed.iter().find(|one| Some(one.name) == choice);
        let Some(found) = picked.or(installed.first()) else {
            return Err(AppError::new(
                "no_formatter",
                format!("No formatter for {} is installed.", family.label()),
            ));
        };
        let file = self.root.join(rel);
        let part = lines.filter(|_| found.ranges);
        let args = arguments(found.name, &self.root, &file, text, part);
        let folder = file.parent().unwrap_or(&self.root);
        let env = env_for(family, env);
        let output =
            run(&found.program, &args, folder, text, &env, FORMAT_LIMIT)
                .map_err(|problem| failure(found.name, problem))?;
        let old: Vec<&str> = lines_of(text);
        let new: Vec<&str> = lines_of(&output);
        Ok(Formatted {
            formatter: found.name,
            hunks: hunks(&old, &new),
            whole: lines.is_some() && part.is_none(),
        })
    }
}

/// The lines of `text` without their line breaks. A line break at the end
/// of the text ends the last line and does not start an empty one.
fn lines_of(text: &str) -> Vec<&str> {
    let body = text.strip_suffix('\n').unwrap_or(text);
    body.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .collect()
}

/// The arguments the formatter `name` is started with, so that it reads
/// the text of the file `file` from its standard input and prints the
/// formatted text. `lines` is the first and the last line to format,
/// counted from 1, or `None` for the whole text.
///
/// Each formatter is told the path of the file, where it has a way to be
/// told, because it picks the language and the rules of the project by
/// that path.
fn arguments(
    name: &str,
    root: &Path,
    file: &Path,
    text: &str,
    lines: Option<(usize, usize)>,
) -> Vec<String> {
    let path = file.to_string_lossy().into_owned();
    let mut args: Vec<String> = Vec::new();
    match name {
        "clang-format" => {
            args.push(format!("--assume-filename={path}"));
            if let Some((first, last)) = lines {
                args.push(format!("--lines={first}:{last}"));
            }
        }
        // `rustfmt` does not read `Cargo.toml`. `cargo fmt` reads the
        // edition of the package there and passes it on, and so does
        // this.
        "rustfmt" => {
            args.extend(["--emit".to_string(), "stdout".to_string()]);
            if let Some(edition) = rust_edition(root, file) {
                args.extend(["--edition".to_string(), edition]);
            }
        }
        "prettier" => {
            args.extend(["--stdin-filepath".to_string(), path]);
            // Prettier counts a place in the text in the units of a
            // JavaScript string. The range is from the start of the first
            // line to the end of the last line.
            if let Some((first, last)) = lines {
                let (start, end) = units_of_lines(text, first, last);
                args.extend([
                    "--range-start".to_string(),
                    start.to_string(),
                    "--range-end".to_string(),
                    end.to_string(),
                ]);
            }
        }
        "ruff" => {
            args.extend([
                "format".to_string(),
                "--stdin-filename".to_string(),
                path,
            ]);
            // The range of `ruff` ends in front of the line that is named
            // last.
            if let Some((first, last)) = lines {
                args.extend([
                    "--range".to_string(),
                    format!("{first}-{}", last + 1),
                ]);
            }
            args.push("-".to_string());
        }
        "black" => {
            args.extend([
                "-q".to_string(),
                "--stdin-filename".to_string(),
                path,
            ]);
            if let Some((first, last)) = lines {
                args.extend([
                    "--line-ranges".to_string(),
                    format!("{first}-{last}"),
                ]);
            }
            args.push("-".to_string());
        }
        // `gofmt` reads its standard input when it gets no file.
        _ => {}
    }
    args
}

/// The environment a formatter of `family` is started with, made from the
/// environment `env` of the user's login shell.
///
/// Prettier formats the script and the style of a Svelte file as files of
/// their own. When one of them has a syntax error, it leaves that part as
/// it is and ends without an error. With `PRETTIER_DEBUG` set it ends with
/// the error, and the text it prints for a file without one is the same.
fn env_for(family: Family, env: &ShellEnv) -> ShellEnv {
    let mut vars = env.vars().clone();
    if family == Family::Svelte {
        vars.insert("PRETTIER_DEBUG".to_string(), "1".to_string());
    }
    ShellEnv::from_vars(vars)
}

/// Where the lines `first` to `last` of `text`, counted from 1, start and
/// end in `text`, counted in the units of a JavaScript string (UTF-16
/// code units). The end is behind the last character of the line `last`
/// and in front of its line break.
fn units_of_lines(text: &str, first: usize, last: usize) -> (usize, usize) {
    let mut start = 0;
    let mut end = 0;
    let mut at = 0;
    for (index, line) in text.split('\n').enumerate() {
        let number = index + 1;
        let units = line.encode_utf16().count();
        if number == first {
            start = at;
        }
        if number <= last {
            end = at + units;
        }
        at += units + 1;
    }
    (start, end.max(start))
}

/// The edition of Rust the file `file` is written in, as `cargo fmt`
/// finds it: the `edition` of the package in the nearest `Cargo.toml`
/// above the file, up to the folder `root` of the workspace.
///   - A package that names no edition has the edition 2015.
///   - A package that takes its edition from its workspace
///     (`edition.workspace = true`) has the edition a `Cargo.toml` further
///     up names under `[workspace.package]`.
///   - `None` when no `Cargo.toml` with a package is found.
fn rust_edition(root: &Path, file: &Path) -> Option<String> {
    // True once the package of the file was found and takes its edition
    // from its workspace.
    let mut from_workspace = false;
    let mut folder = file.to_path_buf();
    while folder.pop() {
        let manifest = std::fs::read_to_string(folder.join("Cargo.toml"))
            .ok()
            .and_then(|text| text.parse::<toml::Table>().ok());
        if let Some(manifest) = manifest {
            if from_workspace {
                let edition = manifest
                    .get("workspace")
                    .and_then(|workspace| workspace.get("package"))
                    .and_then(|package| package.get("edition"))
                    .and_then(|edition| edition.as_str());
                if let Some(edition) = edition {
                    return Some(edition.to_string());
                }
            } else if let Some(package) = manifest.get("package") {
                match package.get("edition") {
                    None => return Some("2015".to_string()),
                    Some(toml::Value::String(edition)) => {
                        return Some(edition.clone())
                    }
                    Some(_) => from_workspace = true,
                }
            }
        }
        if folder == root {
            break;
        }
    }
    None
}

/// Why a run of a formatter gave no text.
#[derive(Debug, PartialEq)]
enum Problem {
    /// The program could not be started, and why.
    NotStarted(String),
    /// The program ended with an error. The text is the first line it
    /// printed as its error, which can be empty.
    Failed(String),
    /// The program was still running at the time limit and was ended.
    TooLong,
    /// The program printed text that is not UTF-8.
    NotText,
}

/// `problem` of the formatter `name` as the error the interface shows.
fn failure(name: &str, problem: Problem) -> AppError {
    let message = match problem {
        Problem::NotStarted(why) => {
            format!("{name} could not be started: {why}")
        }
        Problem::Failed(line) if line.is_empty() => {
            format!("{name} ended with an error.")
        }
        Problem::Failed(line) => format!("{name}: {line}"),
        Problem::TooLong => format!(
            "{name} took longer than {} seconds and was stopped.",
            FORMAT_LIMIT.as_secs()
        ),
        Problem::NotText => {
            format!("{name} printed text that is not UTF-8.")
        }
    };
    AppError::new("format_failed", message)
}

/// Starts `program` with `args` in the folder `folder`, writes `input` to
/// its standard input, and returns what it printed. The program is ended
/// when it is still running after `limit`.
///
/// Three threads work beside the calling one, so that no pipe fills up
/// while another one is waited for: one writes the input, one reads the
/// output, and one reads the errors. The calling thread waits for the
/// output to end and is woken when it does.
///
/// None of the three threads is waited for. Each ends by itself when the
/// program has closed its end of the pipe. A program that was ended can
/// have started another program that still holds a pipe open, and waiting
/// for the thread would then wait for that program.
fn run(
    program: &Path,
    args: &[String],
    folder: &Path,
    input: &str,
    env: &ShellEnv,
    limit: Duration,
) -> std::result::Result<String, Problem> {
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(folder)
        .env_clear()
        .envs(env.vars())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    quiet(&mut command);
    let began = Instant::now();
    let mut child = command
        .spawn()
        .map_err(|error| Problem::NotStarted(error.to_string()))?;
    let (Some(mut stdin), Some(mut stdout), Some(mut stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(Problem::NotStarted("it has no pipes".to_string()));
    };
    let text = input.to_string();
    std::thread::spawn(move || {
        // A program that ends early closes its input. That is not an
        // error of its own: the program then ends with an error or
        // prints what it has.
        let _ = stdin.write_all(text.as_bytes());
    });
    let (error_sender, error_receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stderr.read_to_end(&mut buffer);
        let _ = error_sender.send(buffer);
    });
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stdout.read_to_end(&mut buffer);
        let _ = sender.send(buffer);
    });

    let output = receiver.recv_timeout(limit);
    // The output ended, so the program is ending. It gets the rest of the
    // time limit to do so.
    let mut status = None;
    if output.is_ok() {
        while status.is_none() && began.elapsed() < limit {
            match child.try_wait() {
                Ok(Some(ended)) => status = Some(ended),
                Ok(None) => std::thread::sleep(Duration::from_millis(2)),
                Err(_) => break,
            }
        }
    }
    let (Ok(output), Some(status)) = (output, status) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(Problem::TooLong);
    };
    if !status.success() {
        // The program has ended, so its errors are all there, or come
        // within the rest of the time limit.
        let rest = limit.saturating_sub(began.elapsed());
        let errors = error_receiver.recv_timeout(rest).unwrap_or_default();
        let printed = String::from_utf8_lossy(&errors);
        let line = printed
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("");
        return Err(Problem::Failed(line.to_string()));
    }
    String::from_utf8(output).map_err(|_| Problem::NotText)
}

/// The lines that differ between the lines `old` and the lines `new`, as
/// changes of `old` in the order they are in the text.
///
/// The lines at the start and at the end that are the same in both are
/// left out first. In what is between them, a line that is in `old` once
/// and in `new` once, with the same text, is taken as the same line when
/// that keeps the lines in their order. The lines between two such lines
/// are one change, without the lines at its start and at its end that are
/// the same in both.
///
/// This goes through each line a fixed number of times, and sorts the
/// lines that are in both texts once, so a long file takes little longer
/// than a short one for each of its lines. The changes it finds are
/// correct, and they are not always the fewest possible.
pub fn hunks(old: &[&str], new: &[&str]) -> Vec<Hunk> {
    let mut found = Vec::new();
    let mut old_at = 0;
    let mut new_at = 0;
    for (old_line, new_line) in same_lines(old, new) {
        gap(old, new, old_at..old_line, new_at..new_line, &mut found);
        old_at = old_line + 1;
        new_at = new_line + 1;
    }
    gap(old, new, old_at..old.len(), new_at..new.len(), &mut found);
    found
}

/// Adds the change that turns the lines `old[from]` into the lines
/// `new[to]` to `found`, without the lines at the start and at the end of
/// the two that are the same. Adds nothing when all of them are the same.
fn gap(
    old: &[&str],
    new: &[&str],
    from: std::ops::Range<usize>,
    to: std::ops::Range<usize>,
    found: &mut Vec<Hunk>,
) {
    let (mut from, mut to) = (from, to);
    while from.start < from.end
        && to.start < to.end
        && old[from.start] == new[to.start]
    {
        from.start += 1;
        to.start += 1;
    }
    while from.start < from.end
        && to.start < to.end
        && old[from.end - 1] == new[to.end - 1]
    {
        from.end -= 1;
        to.end -= 1;
    }
    if from.is_empty() && to.is_empty() {
        return;
    }
    found.push(Hunk {
        at: from.start,
        removed: from.len(),
        added: new[to].iter().map(|line| line.to_string()).collect(),
    });
}

/// Pairs of a position in `old` and a position in `new` that hold the
/// same line, in the order of the text. A pair is made of a line that is
/// in `old` exactly once and in `new` exactly once. Of those pairs, the
/// longest list is kept in which the positions grow in both texts.
fn same_lines(old: &[&str], new: &[&str]) -> Vec<(usize, usize)> {
    // For each text of a line: how often it is in `old` and in `new`, and
    // where it was seen last in each.
    let mut seen: HashMap<&str, [usize; 4]> = HashMap::new();
    for (at, line) in old.iter().enumerate() {
        let entry = seen.entry(line).or_insert([0; 4]);
        entry[0] += 1;
        entry[1] = at;
    }
    for (at, line) in new.iter().enumerate() {
        let entry = seen.entry(line).or_insert([0; 4]);
        entry[2] += 1;
        entry[3] = at;
    }
    let mut pairs: Vec<(usize, usize)> = seen
        .values()
        .filter(|entry| entry[0] == 1 && entry[2] == 1)
        .map(|entry| (entry[1], entry[3]))
        .collect();
    pairs.sort_unstable();

    // The longest list of pairs whose positions in `new` grow, found by
    // patience sorting. `ends[n]` is the pair that ends the best list of
    // `n + 1` pairs so far, and `before[i]` the pair in front of pair `i`
    // in its list.
    let mut ends: Vec<usize> = Vec::new();
    let mut before: Vec<Option<usize>> = vec![None; pairs.len()];
    for (index, pair) in pairs.iter().enumerate() {
        let place = ends.partition_point(|&end| pairs[end].1 < pair.1);
        if place > 0 {
            before[index] = Some(ends[place - 1]);
        }
        if place == ends.len() {
            ends.push(index);
        } else {
            ends[place] = index;
        }
    }
    let mut kept = Vec::with_capacity(ends.len());
    let mut next = ends.last().copied();
    while let Some(index) = next {
        kept.push(pairs[index]);
        next = before[index];
    }
    kept.reverse();
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `old` after the changes `hunks` were made to it.
    fn applied(old: &[&str], hunks: &[Hunk]) -> Vec<String> {
        let mut lines: Vec<String> =
            old.iter().map(|line| line.to_string()).collect();
        for hunk in hunks.iter().rev() {
            lines.splice(hunk.at..hunk.at + hunk.removed, hunk.added.clone());
        }
        lines
    }

    #[test]
    fn two_texts_that_are_the_same_have_no_change() {
        assert!(hunks(&["a", "b"], &["a", "b"]).is_empty());
        assert!(hunks(&[], &[]).is_empty());
    }

    #[test]
    fn a_change_names_only_the_lines_that_differ() {
        let old = [
            "func a(){",
            "  x:=1",
            "}",
            "",
            "func b() {",
            "\ty := 2",
            "}",
        ];
        let new = [
            "func a() {",
            "\tx := 1",
            "}",
            "",
            "func b() {",
            "\ty := 2",
            "}",
        ];
        assert_eq!(
            hunks(&old, &new),
            vec![Hunk {
                at: 0,
                removed: 2,
                added: vec!["func a() {".to_string(), "\tx := 1".to_string()],
            }]
        );
    }

    #[test]
    fn changes_far_apart_are_changes_of_their_own() {
        let old = ["a=1", "keep one", "keep two", "b=2", "keep three", "c=3"];
        let new = [
            "a = 1",
            "keep one",
            "keep two",
            "b = 2",
            "keep three",
            "c = 3",
        ];
        let found = hunks(&old, &new);
        let places: Vec<(usize, usize)> =
            found.iter().map(|hunk| (hunk.at, hunk.removed)).collect();
        assert_eq!(places, vec![(0, 1), (3, 1), (5, 1)]);
        assert_eq!(applied(&old, &found), new);
    }

    #[test]
    fn lines_that_are_added_and_removed_keep_the_lines_around_them() {
        // A formatter splits one line into two and joins two into one.
        let old = ["if x { y() }", "same", "a(", "  b)", "end"];
        let new = ["if x {", "    y()", "}", "same", "a(b)", "end"];
        let found = hunks(&old, &new);
        assert_eq!(applied(&old, &found), new);
        assert_eq!(found.len(), 2);
        assert_eq!(
            (found[0].at, found[0].removed, found[0].added.len()),
            (0, 1, 3)
        );
        assert_eq!(
            (found[1].at, found[1].removed, found[1].added.len()),
            (2, 2, 1)
        );
    }

    #[test]
    fn lines_that_repeat_do_not_confuse_the_changes() {
        let old = ["}", "x=1", "}", "}", "y=2", "}", "z=3"];
        let new = ["}", "x = 1", "}", "}", "y = 2", "}", "z = 3"];
        let found = hunks(&old, &new);
        assert_eq!(applied(&old, &found), new);
    }

    #[test]
    fn a_text_that_changes_in_every_line_is_one_change() {
        let old = ["a", "b", "c"];
        let new = ["x", "y"];
        assert_eq!(
            hunks(&old, &new),
            vec![Hunk {
                at: 0,
                removed: 3,
                added: vec!["x".to_string(), "y".to_string()],
            }]
        );
    }

    #[test]
    fn the_lines_of_a_text_are_without_their_line_breaks() {
        assert_eq!(lines_of("a\r\nb\n"), vec!["a", "b"]);
        assert_eq!(lines_of("a\nb"), vec!["a", "b"]);
        assert_eq!(lines_of(""), vec![""]);
    }

    #[test]
    fn each_formatter_is_told_the_file_and_the_lines_in_its_own_way() {
        let root = Path::new("/work");
        let file = Path::new("/work/src/a.x");
        let text = "one\ntwö\nthree\n";
        let args = |name: &str, lines| arguments(name, root, file, text, lines);
        assert_eq!(
            args("clang-format", Some((2, 3))),
            ["--assume-filename=/work/src/a.x", "--lines=2:3"]
        );
        assert_eq!(
            args("clang-format", None),
            ["--assume-filename=/work/src/a.x"]
        );
        assert!(args("gofmt", Some((2, 3))).is_empty());
        // The second line starts after "one" and its line break, and the
        // third line ends after 4 + 4 + 5 units.
        assert_eq!(
            args("prettier", Some((2, 3))),
            [
                "--stdin-filepath",
                "/work/src/a.x",
                "--range-start",
                "4",
                "--range-end",
                "13"
            ]
        );
        assert_eq!(
            args("ruff", Some((2, 3))),
            [
                "format",
                "--stdin-filename",
                "/work/src/a.x",
                "--range",
                "2-4",
                "-"
            ]
        );
        assert_eq!(
            args("black", Some((2, 3))),
            [
                "-q",
                "--stdin-filename",
                "/work/src/a.x",
                "--line-ranges",
                "2-3",
                "-"
            ]
        );
        assert_eq!(
            args("black", None),
            ["-q", "--stdin-filename", "/work/src/a.x", "-"]
        );
    }

    #[test]
    fn the_edition_of_a_rust_file_is_the_one_of_its_package() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let write = |rel: &str, text: &str| {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(
            "Cargo.toml",
            "[workspace]\nmembers = [\"a\", \"b\", \"c\"]\n\n\
             [workspace.package]\nedition = \"2024\"\n",
        );
        write(
            "a/Cargo.toml",
            "[package]\nname = \"a\"\nedition = \"2021\"\n",
        );
        write(
            "b/Cargo.toml",
            "[package]\nname = \"b\"\nedition.workspace = true\n",
        );
        write("c/Cargo.toml", "[package]\nname = \"c\"\n");
        let edition = |rel: &str| rust_edition(root, &root.join(rel));
        assert_eq!(edition("a/src/lib.rs").as_deref(), Some("2021"));
        assert_eq!(edition("b/src/deep/x.rs").as_deref(), Some("2024"));
        assert_eq!(edition("c/src/lib.rs").as_deref(), Some("2015"));
        // The file is in no package.
        assert_eq!(edition("notes.rs"), None);
    }

    #[cfg(unix)]
    mod programs {
        use super::*;

        fn sh(
            script: &str,
            input: &str,
            limit: Duration,
        ) -> std::result::Result<String, Problem> {
            let env = ShellEnv::from_vars([(
                "PATH".to_string(),
                "/usr/bin:/bin".to_string(),
            )]);
            run(
                Path::new("/bin/sh"),
                &["-c".to_string(), script.to_string()],
                Path::new("/"),
                input,
                &env,
                limit,
            )
        }

        #[test]
        fn a_program_gets_the_text_and_its_output_is_the_answer() {
            let limit = Duration::from_secs(5);
            assert_eq!(
                sh("tr a-z A-Z", "one\ntwo\n", limit).unwrap(),
                "ONE\nTWO\n"
            );
            // A text that is larger than a pipe holds at once.
            let long = "line of text\n".repeat(200_000);
            assert_eq!(sh("cat", &long, limit).unwrap(), long);
        }

        #[test]
        fn a_program_that_fails_gives_the_first_line_of_its_error() {
            let limit = Duration::from_secs(5);
            let failed = sh(
                "cat >/dev/null; echo; echo ' bad code at 2:7 ' >&2; echo more >&2; exit 2",
                "x",
                limit,
            );
            assert_eq!(
                failed,
                Err(Problem::Failed("bad code at 2:7".to_string()))
            );
            assert_eq!(
                sh("exit 1", "x", limit),
                Err(Problem::Failed(String::new()))
            );
        }

        #[test]
        fn a_program_that_runs_too_long_is_ended() {
            let began = Instant::now();
            let late = sh("exec sleep 30", "x", Duration::from_millis(200));
            assert_eq!(late, Err(Problem::TooLong));
            assert!(began.elapsed() < Duration::from_secs(5));
        }

        #[test]
        fn a_program_that_is_missing_cannot_be_started() {
            let env = ShellEnv::from_vars([]);
            let missing = run(
                Path::new("/no/such/formatter"),
                &[],
                Path::new("/"),
                "x",
                &env,
                Duration::from_secs(1),
            );
            assert!(matches!(missing, Err(Problem::NotStarted(_))));
        }
    }
}
