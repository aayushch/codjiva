//! Finding text in the files of the workspace.
//!
//! The user types some text and the search lists every place where a file
//! holds it. The text is searched for as it is typed, or as a regular
//! expression when the user asks for that. Every file is searched line by
//! line, so a match never runs over the end of a line.
//!
//! The user can also name the files to search and the files to leave out,
//! with glob patterns such as `*.go` or `docs`. [`file_filter`] says how a
//! pattern is read.

use crate::index::Index;
use crate::text::read_text;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use rayon::prelude::*;
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

/// The search stops after this many matches.
pub const MAX_TEXT_HITS: usize = 2000;

/// This many files are searched between two reports of results.
const FILES_PER_REPORT: usize = 256;

/// The line of code sent with a match is cut to this many characters.
const PREVIEW_CHARS: usize = 300;

/// When a line is longer than [`PREVIEW_CHARS`], the text sent with a match
/// starts this many characters in front of the match, so that the match is
/// inside the text.
const PREVIEW_LEAD: usize = 40;

/// What the user asked to find.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TextQuery {
    /// The text to find, or the regular expression when `regex` is true.
    pub text: String,
    /// When false, capital and small letters count as the same.
    pub match_case: bool,
    /// When true, a match must not have a letter, a digit or an underscore
    /// directly in front of it or directly after it.
    pub whole_word: bool,
    /// When true, `text` is a regular expression.
    pub regex: bool,
    /// Glob patterns with commas between them, as the user typed them.
    /// When there is at least one pattern, only the files that one of the
    /// patterns matches are searched. [`file_filter`] says how a pattern is
    /// read.
    pub include: String,
    /// Glob patterns with commas between them, as the user typed them. A
    /// file that one of the patterns matches is not searched, also when a
    /// pattern of `include` matches it.
    pub exclude: String,
}

/// A [`TextQuery`] made ready for searching.
pub struct TextPattern {
    regex: Regex,
    /// True when the query is plain text and not a regular expression. A
    /// whole file can then be tested once before its lines are searched.
    plain: bool,
}

/// Makes `query` ready for searching. Fails with a short reason when the
/// query is a regular expression that cannot be read.
pub fn text_pattern(query: &TextQuery) -> Result<TextPattern, String> {
    let mut source = if query.regex {
        query.text.clone()
    } else {
        regex::escape(&query.text)
    };
    if query.whole_word {
        source = format!(r"\b(?:{source})\b");
    }
    RegexBuilder::new(&source)
        .case_insensitive(!query.match_case)
        .build()
        .map(|regex| TextPattern {
            regex,
            plain: !query.regex,
        })
        .map_err(|error| reason_of(&error.to_string()))
}

/// The last line of what the regex library says about a pattern it cannot
/// read. That line names the mistake, such as `unclosed group`. The lines in
/// front of it draw the pattern with a mark under the mistake, which is of no
/// use in one line of the interface.
fn reason_of(message: &str) -> String {
    let last = message.lines().last().unwrap_or(message).trim();
    last.strip_prefix("error: ").unwrap_or(last).to_string()
}

/// Which files a search reads. [`file_filter`] makes one from the `include`
/// and the `exclude` of a [`TextQuery`].
pub struct FileFilter {
    /// The patterns of `include`. `None` when `include` holds no pattern,
    /// and then no file is left out because of `include`.
    include: Option<GlobSet>,
    /// The patterns of `exclude`.
    exclude: GlobSet,
}

impl FileFilter {
    /// True when the search reads the file at `path`. `path` is relative to
    /// the root of the workspace.
    pub fn allows(&self, path: &str) -> bool {
        self.include.as_ref().is_none_or(|set| set.is_match(path))
            && !self.exclude.is_match(path)
    }
}

/// A glob pattern of a [`TextQuery`] that cannot be read.
#[derive(Debug, Clone, PartialEq)]
pub struct BadGlob {
    /// The pattern as the user typed it.
    pub pattern: String,
    /// The mistake in a few words, such as `unclosed character class`.
    pub reason: String,
}

/// Makes the [`FileFilter`] of `query` from its `include` and its `exclude`.
/// Fails when one of the patterns cannot be read.
///
/// Each of the two texts is a list of glob patterns with commas between
/// them, such as `*.go, docs`. A comma inside braces does not end a
/// pattern, so `*.{go,rs}` is one pattern.
///
/// How a pattern is matched against the path of a file, which is relative
/// to the root of the workspace:
///   - `*` stands for any characters inside one name of the path. `?`
///     stands for one such character.
///   - `**` stands for any number of folders.
///   - `{go,rs}` stands for `go` or `rs`. `[abc]` stands for one of the
///     characters `a`, `b` and `c`.
///   - Capital and small letters count as the same.
///   - A pattern matches at any depth. `*.go` matches `main.go` and
///     `orders/total.go`.
///   - A pattern that starts with `./` or `/` matches only from the root of
///     the workspace. `./docs` matches the folder `docs` at the root and
///     not `web/docs`.
///   - A pattern that matches a folder also matches every file in that
///     folder and in the folders below it. `docs` matches
///     `docs/api/notes.md`.
pub fn file_filter(query: &TextQuery) -> Result<FileFilter, BadGlob> {
    let patterns = patterns_of(&query.include);
    Ok(FileFilter {
        include: if patterns.is_empty() {
            None
        } else {
            Some(glob_set(&patterns)?)
        },
        exclude: glob_set(&patterns_of(&query.exclude))?,
    })
}

/// The patterns of `list`, which holds glob patterns with commas between
/// them. A comma inside braces does not end a pattern. The spaces around a
/// pattern are left out, and so is a pattern with nothing in it.
fn patterns_of(list: &str) -> Vec<String> {
    let mut patterns = Vec::new();
    let mut pattern = String::new();
    // How many braces are open at the character being read.
    let mut open = 0usize;
    for character in list.chars() {
        match character {
            '{' => open += 1,
            '}' => open = open.saturating_sub(1),
            _ => {}
        }
        if character == ',' && open == 0 {
            patterns.push(std::mem::take(&mut pattern));
        } else {
            pattern.push(character);
        }
    }
    patterns.push(pattern);
    patterns
        .iter()
        .map(|pattern| pattern.trim().to_string())
        .filter(|pattern| !pattern.is_empty())
        .collect()
}

/// A set that matches the paths that at least one of `patterns` matches.
/// Fails when a pattern cannot be read, and names the first such pattern.
fn glob_set(patterns: &[String]) -> Result<GlobSet, BadGlob> {
    let bad = |pattern: &str, error: &globset::Error| {
        // The library adds advice after a semicolon, which is too long for
        // one line of the interface.
        let reason = error.kind().to_string();
        let reason = reason.split(';').next().unwrap_or(&reason).trim();
        BadGlob {
            pattern: pattern.to_string(),
            reason: reason.to_string(),
        }
    };
    let mut set = GlobSetBuilder::new();
    for pattern in patterns {
        for glob in globs_of(pattern) {
            let glob = GlobBuilder::new(&glob)
                .literal_separator(true)
                .case_insensitive(true)
                .build()
                .map_err(|error| bad(pattern, &error))?;
            set.add(glob);
        }
    }
    // Building the set fails only for the patterns taken together, for
    // example when they are too many, so all of them are named.
    set.build()
        .map_err(|error| bad(&patterns.join(", "), &error))
}

/// The two globs that one pattern of the user stands for. The first
/// matches the file or the folder that the pattern names, and the second
/// matches everything inside such a folder.
fn globs_of(pattern: &str) -> [String; 2] {
    let from_root = pattern
        .strip_prefix("./")
        .or_else(|| pattern.strip_prefix('/'));
    let named = from_root.unwrap_or(pattern).trim_end_matches('/');
    let glob = if named.is_empty() {
        // The pattern is `./` or `/`, which is the root of the workspace.
        return ["**".to_string(), "**".to_string()];
    } else if from_root.is_some() || named.starts_with("**/") {
        named.to_string()
    } else {
        format!("**/{named}")
    };
    let inside = format!("{glob}/**");
    [glob, inside]
}

/// One place where the text stands.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextHit {
    pub path: String,
    /// The line, counted from 1.
    pub line: u32,
    /// The columns of the first character of the match and of the character
    /// after its last, in UTF-16 code units.
    pub column: u32,
    pub end_column: u32,
    /// The line of code, for showing it in a list. A line longer than
    /// [`PREVIEW_CHARS`] characters is cut, and then `text` may start in the
    /// middle of the line.
    pub text: String,
    /// The column of the first character of the match inside `text`, in
    /// UTF-16 code units. It is the same as `column` unless `text` starts in
    /// the middle of the line.
    pub text_column: u32,
}

/// What a search for text reports while it runs.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum TextEvent {
    /// More matches, in the order they should be listed.
    #[serde(rename_all = "camelCase")]
    Found { hits: Vec<TextHit> },
    /// The search has ended. `total` is the number of matches reported and
    /// `files` the number of files they are in. `truncated` is true when
    /// the search stopped at [`MAX_TEXT_HITS`] and there may be more.
    #[serde(rename_all = "camelCase")]
    Done {
        total: usize,
        files: usize,
        truncated: bool,
    },
}

/// The number of UTF-16 code units in `text`.
fn units(text: &str) -> u32 {
    text.encode_utf16().count() as u32
}

/// The match at bytes `start` to `end` of `code`, which is line `line` of
/// the file at `path`.
fn hit_at(
    path: &str,
    line: u32,
    code: &str,
    start: usize,
    end: usize,
) -> TextHit {
    let column = units(&code[..start]);
    // A line that is short enough is sent whole. A longer one is sent from a
    // few characters in front of the match.
    let from = if code.chars().nth(PREVIEW_CHARS).is_none() {
        0
    } else {
        let lead = code[..start].chars().count().saturating_sub(PREVIEW_LEAD);
        code.char_indices().nth(lead).map_or(0, |(at, _)| at)
    };
    let shown = &code[from..];
    let text = match shown.char_indices().nth(PREVIEW_CHARS) {
        Some((cut, _)) => &shown[..cut],
        None => shown,
    };
    TextHit {
        path: path.to_string(),
        line,
        column,
        end_column: column + units(&code[start..end]),
        text: text.to_string(),
        text_column: units(&code[from..start]),
    }
}

/// The matches of `pattern` in `code`, which is line `line` of the file at
/// `path`. `code` can have a carriage return at its end, which is not part
/// of the line. A regular expression such as `x*` matches nothing at all in
/// many places. Those are not results.
pub fn hits_in_line<'a>(
    path: &'a str,
    line: u32,
    code: &'a str,
    pattern: &'a TextPattern,
) -> impl Iterator<Item = TextHit> + 'a {
    let code = code.trim_end_matches('\r');
    pattern
        .regex
        .find_iter(code)
        .filter(|found| !found.is_empty())
        .map(move |found| hit_at(path, line, code, found.start(), found.end()))
}

/// The matches of `pattern` in `text`, the content of the file at `path`,
/// in the order of the file. At most [`MAX_TEXT_HITS`] are returned.
fn in_file(path: &str, text: &str, pattern: &TextPattern) -> Vec<TextHit> {
    // Plain text never holds a line break, so a file that does not hold it
    // anywhere has no line that holds it. A regular expression is not
    // tested this way, because `^` and `$` mean the ends of a line here and
    // the ends of the whole text there.
    if pattern.plain && !pattern.regex.is_match(text) {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for (row, code) in text.split('\n').enumerate() {
        for hit in hits_in_line(path, row as u32 + 1, code, pattern) {
            hits.push(hit);
            if hits.len() == MAX_TEXT_HITS {
                return hits;
            }
        }
    }
    hits
}

/// Searches `files`, which are paths inside the workspace of `index`, for
/// `pattern`, and hands the matches to `report` as they are found, in the
/// order of `files`. The last report is always [`TextEvent::Done`].
///
/// Three kinds of file are not searched:
///   - A file that `filter` does not allow.
///   - A file that is not text (see [`read_text`]).
///   - A file that is too large for the source view to show in full (see
///     [`read_text`]).
///
/// The search can take seconds in a large workspace. Setting `cancel` to
/// true from another thread ends it early; `Done` is still reported.
pub fn search_text(
    index: &Index,
    files: &[String],
    pattern: &TextPattern,
    filter: &FileFilter,
    cancel: &AtomicBool,
    report: &mut dyn FnMut(TextEvent),
) {
    let files: Vec<&String> =
        files.iter().filter(|file| filter.allows(file)).collect();
    let mut total = 0;
    let mut files_with = 0;
    for batch in files.chunks(FILES_PER_REPORT) {
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        let found: Vec<Vec<TextHit>> = index.pool().install(|| {
            batch
                .par_iter()
                .map(|&file| {
                    read_text(&index.root().join(file))
                        .map(|text| in_file(file, &text, pattern))
                        .unwrap_or_default()
                })
                .collect()
        });
        let mut hits = Vec::new();
        let mut truncated = false;
        for of_file in found {
            if of_file.is_empty() {
                continue;
            }
            let room = MAX_TEXT_HITS - total - hits.len();
            if room == 0 {
                truncated = true;
                break;
            }
            truncated = of_file.len() > room;
            files_with += 1;
            hits.extend(of_file.into_iter().take(room));
            if truncated {
                break;
            }
        }
        total += hits.len();
        if !hits.is_empty() {
            report(TextEvent::Found { hits });
        }
        if truncated || total >= MAX_TEXT_HITS {
            return report(TextEvent::Done {
                total,
                files: files_with,
                truncated: true,
            });
        }
    }
    report(TextEvent::Done {
        total,
        files: files_with,
        truncated: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::Arc;

    fn workspace(
        files: &[(&str, &str)],
    ) -> (tempfile::TempDir, Arc<Index>, Vec<String>) {
        let dir = tempfile::tempdir().unwrap();
        for (rel, text) in files {
            let path = dir.path().join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        let index = Index::new(dir.path());
        let listed = files.iter().map(|(rel, _)| rel.to_string()).collect();
        (dir, index, listed)
    }

    fn query(text: &str) -> TextQuery {
        TextQuery {
            text: text.to_string(),
            ..TextQuery::default()
        }
    }

    /// Runs a search and returns its matches and what its last report said:
    /// the number of matches, the number of files and whether it was cut.
    fn run(
        index: &Index,
        files: &[String],
        query: &TextQuery,
    ) -> (Vec<TextHit>, (usize, usize, bool)) {
        let pattern = text_pattern(query).expect("the query can be read");
        let filter = file_filter(query).expect("the globs can be read");
        let mut hits = Vec::new();
        let mut end = None;
        search_text(
            index,
            files,
            &pattern,
            &filter,
            &AtomicBool::new(false),
            &mut |event| match event {
                TextEvent::Found { hits: more } => hits.extend(more),
                TextEvent::Done {
                    total,
                    files,
                    truncated,
                } => end = Some((total, files, truncated)),
            },
        );
        (hits, end.expect("the search reports its end"))
    }

    fn places(hits: &[TextHit]) -> Vec<String> {
        hits.iter()
            .map(|hit| {
                format!(
                    "{}:{}:{}-{}",
                    hit.path, hit.line, hit.column, hit.end_column
                )
            })
            .collect()
    }

    const ORDERS: &str = "package orders\n\nfunc Total(items []Item) int {\n\
        \tsum := 0\n\tfor _, item := range items {\n\t\tsum += item.Price\n\
        \t}\n\treturn sum\n}\n";
    const NOTES: &str = "The total is the sum of the prices.\nTOTAL is \
        printed last.\n";

    #[test]
    fn text_is_found_in_every_file_in_the_order_of_the_list() {
        let (_dir, index, files) =
            workspace(&[("docs/notes.md", NOTES), ("orders/total.go", ORDERS)]);
        let (hits, end) = run(&index, &files, &query("total"));
        assert_eq!(
            places(&hits),
            vec![
                "docs/notes.md:1:4-9",
                "docs/notes.md:2:0-5",
                "orders/total.go:3:5-10",
            ]
        );
        assert_eq!(end, (3, 2, false));
        assert_eq!(hits[2].text, "func Total(items []Item) int {");
        assert_eq!(hits[2].text_column, 5);
    }

    #[test]
    fn capital_letters_count_only_when_the_case_is_matched() {
        let (_dir, index, files) = workspace(&[("docs/notes.md", NOTES)]);
        let exact = TextQuery {
            match_case: true,
            ..query("TOTAL")
        };
        let (hits, _) = run(&index, &files, &exact);
        assert_eq!(places(&hits), vec!["docs/notes.md:2:0-5"]);
    }

    #[test]
    fn a_whole_word_is_not_found_inside_a_longer_word() {
        let (_dir, index, files) = workspace(&[("orders/total.go", ORDERS)]);
        // `item` stands alone twice in line 5 and once in line 6. It is
        // also a part of `items` and of `Item`.
        let word = TextQuery {
            whole_word: true,
            match_case: true,
            ..query("item")
        };
        let (hits, _) = run(&index, &files, &word);
        assert_eq!(
            places(&hits),
            vec!["orders/total.go:5:8-12", "orders/total.go:6:9-13"]
        );
        let (anywhere, _) = run(&index, &files, &query("item"));
        assert_eq!(anywhere.len(), 5);
    }

    #[test]
    fn plain_text_is_not_read_as_a_regular_expression() {
        let (_dir, index, files) = workspace(&[("orders/total.go", ORDERS)]);
        let (hits, _) = run(&index, &files, &query("items []Item)"));
        assert_eq!(places(&hits), vec!["orders/total.go:3:11-24"]);
        let (none, end) = run(&index, &files, &query("s.m"));
        assert!(none.is_empty());
        assert_eq!(end, (0, 0, false));
    }

    #[test]
    fn a_regular_expression_is_matched_within_each_line() {
        let (_dir, index, files) = workspace(&[
            ("orders/total.go", ORDERS),
            // A file with Windows line endings.
            ("docs/windows.txt", "sum one\r\nlast sum\r\n"),
        ]);
        let pattern = |text: &str| TextQuery {
            regex: true,
            match_case: true,
            ..query(text)
        };
        let (hits, _) = run(&index, &files, &pattern(r"sum\s*(:|\+)="));
        assert_eq!(
            places(&hits),
            vec!["orders/total.go:4:1-7", "orders/total.go:6:2-8"]
        );
        // `^` and `$` are the start and the end of a line.
        let (starts, _) = run(&index, &files, &pattern("^sum"));
        assert_eq!(places(&starts), vec!["docs/windows.txt:1:0-3"]);
        let (ends, _) = run(&index, &files, &pattern("sum$"));
        assert_eq!(
            places(&ends),
            vec!["orders/total.go:8:8-11", "docs/windows.txt:2:5-8"]
        );
        // A pattern that can match nothing at all gives only the places
        // where it matches something.
        let (some, _) = run(&index, &files, &pattern("x*"));
        assert!(some.is_empty());
    }

    #[test]
    fn a_regular_expression_that_cannot_be_read_gives_a_short_reason() {
        let broken = TextQuery {
            regex: true,
            ..query("(sum")
        };
        let reason = text_pattern(&broken).err().expect("a reason");
        assert_eq!(reason, "unclosed group");
        // The same text is fine when it is not a regular expression.
        assert!(text_pattern(&query("(sum")).is_ok());
    }

    /// The paths of `files` that the filter of `include` and `exclude`
    /// allows.
    fn allowed(files: &[&str], include: &str, exclude: &str) -> Vec<String> {
        let filter = file_filter(&TextQuery {
            include: include.to_string(),
            exclude: exclude.to_string(),
            ..TextQuery::default()
        })
        .expect("the globs can be read");
        files
            .iter()
            .filter(|file| filter.allows(file))
            .map(|file| file.to_string())
            .collect()
    }

    const TREE: &[&str] = &[
        "README.md",
        "docs/notes.md",
        "orders/total.go",
        "orders/total_test.go",
        "web/docs/api.md",
        "web/src/cart.ts",
    ];

    #[test]
    fn without_a_glob_every_file_is_searched() {
        assert_eq!(allowed(TREE, "", ""), TREE);
        assert_eq!(allowed(TREE, " , ", ","), TREE);
    }

    #[test]
    fn a_glob_matches_a_file_at_any_depth() {
        assert_eq!(
            allowed(TREE, "*.md", ""),
            vec!["README.md", "docs/notes.md", "web/docs/api.md"]
        );
        assert_eq!(allowed(TREE, "total.go", ""), vec!["orders/total.go"]);
        // `*` does not stand for a part of the path with a `/` in it.
        assert_eq!(allowed(TREE, "web/*.ts", ""), Vec::<String>::new());
        assert_eq!(allowed(TREE, "web/**/*.ts", ""), vec!["web/src/cart.ts"]);
        // Capital and small letters count as the same.
        assert_eq!(allowed(TREE, "readme.MD", ""), vec!["README.md"]);
    }

    #[test]
    fn a_glob_that_matches_a_folder_matches_the_files_inside_it() {
        assert_eq!(
            allowed(TREE, "docs", ""),
            vec!["docs/notes.md", "web/docs/api.md"]
        );
        assert_eq!(allowed(TREE, "web/", ""), TREE[4..]);
        assert_eq!(allowed(TREE, "w*", ""), TREE[4..]);
    }

    #[test]
    fn a_glob_that_starts_at_the_root_does_not_match_deeper() {
        assert_eq!(allowed(TREE, "./docs", ""), vec!["docs/notes.md"]);
        assert_eq!(allowed(TREE, "/docs", ""), vec!["docs/notes.md"]);
        assert_eq!(allowed(TREE, "./*.md", ""), vec!["README.md"]);
        assert_eq!(allowed(TREE, "./", ""), TREE);
    }

    #[test]
    fn globs_are_listed_with_commas_and_braces_keep_their_commas() {
        assert_eq!(
            allowed(TREE, "*.ts, README.md", ""),
            vec!["README.md", "web/src/cart.ts"]
        );
        assert_eq!(
            allowed(TREE, "*.{go,ts}", ""),
            vec!["orders/total.go", "orders/total_test.go", "web/src/cart.ts"]
        );
    }

    #[test]
    fn an_excluded_file_is_left_out_also_when_it_is_included() {
        assert_eq!(
            allowed(TREE, "", "*.md, web"),
            vec!["orders/total.go", "orders/total_test.go"]
        );
        assert_eq!(allowed(TREE, "*.go", "*_test.go"), vec!["orders/total.go"]);
    }

    #[test]
    fn a_glob_that_cannot_be_read_is_named_with_a_short_reason() {
        let bad = file_filter(&TextQuery {
            include: "*.go, src/[a".to_string(),
            ..TextQuery::default()
        })
        .err()
        .expect("a reason");
        assert_eq!(
            bad,
            BadGlob {
                pattern: "src/[a".to_string(),
                reason: "unclosed character class".to_string(),
            }
        );
        let bad = file_filter(&TextQuery {
            exclude: "*.{go,rs".to_string(),
            ..TextQuery::default()
        })
        .err()
        .expect("a reason");
        assert_eq!(bad.pattern, "*.{go,rs");
        assert_eq!(bad.reason, "unclosed alternate group");
    }

    #[test]
    fn only_the_files_the_globs_allow_are_searched() {
        let (_dir, index, files) =
            workspace(&[("docs/notes.md", NOTES), ("orders/total.go", ORDERS)]);
        let only_go = TextQuery {
            include: "*.go".to_string(),
            ..query("total")
        };
        let (hits, end) = run(&index, &files, &only_go);
        assert_eq!(places(&hits), vec!["orders/total.go:3:5-10"]);
        assert_eq!(end, (1, 1, false));
        let no_orders = TextQuery {
            exclude: "orders".to_string(),
            ..query("total")
        };
        let (hits, end) = run(&index, &files, &no_orders);
        assert_eq!(
            places(&hits),
            vec!["docs/notes.md:1:4-9", "docs/notes.md:2:0-5"]
        );
        assert_eq!(end, (2, 1, false));
    }

    #[test]
    fn columns_count_utf16_units_and_a_file_that_is_not_text_is_skipped() {
        let (dir, index, mut files) =
            workspace(&[("docs/wide.txt", "né 🙂 total\n")]);
        fs::write(dir.path().join("blob.bin"), b"total\0total").unwrap();
        files.insert(0, "blob.bin".to_string());
        let (hits, end) = run(&index, &files, &query("total"));
        // The face is two UTF-16 units wide.
        assert_eq!(places(&hits), vec!["docs/wide.txt:1:6-11"]);
        assert_eq!(end, (1, 1, false));
    }

    #[test]
    fn a_long_line_is_sent_from_shortly_before_the_match() {
        let long = format!("{}needle{}\n", "a".repeat(1000), "b".repeat(1000));
        let (_dir, index, files) = workspace(&[("gen/long.txt", &long)]);
        let (hits, _) = run(&index, &files, &query("needle"));
        assert_eq!(places(&hits), vec!["gen/long.txt:1:1000-1006"]);
        let hit = &hits[0];
        assert_eq!(hit.text.chars().count(), PREVIEW_CHARS);
        assert_eq!(hit.text_column as usize, PREVIEW_LEAD);
        assert!(hit.text[PREVIEW_LEAD..].starts_with("needle"));
    }

    #[test]
    fn the_search_stops_at_the_limit_and_says_so() {
        let many = "hit\n".repeat(MAX_TEXT_HITS - 1);
        let (_dir, index, files) = workspace(&[
            ("a.txt", &many),
            ("b.txt", "hit hit hit\n"),
            ("c.txt", "hit\n"),
        ]);
        let (hits, end) = run(&index, &files, &query("hit"));
        assert_eq!(hits.len(), MAX_TEXT_HITS);
        assert_eq!(hits.last().unwrap().path, "b.txt");
        assert_eq!(end, (MAX_TEXT_HITS, 2, true));
    }

    #[test]
    fn a_search_that_was_stopped_still_reports_its_end() {
        let (_dir, index, files) = workspace(&[("orders/total.go", ORDERS)]);
        let pattern = text_pattern(&query("sum")).unwrap();
        let filter = file_filter(&query("sum")).unwrap();
        let mut events = Vec::new();
        search_text(
            &index,
            &files,
            &pattern,
            &filter,
            &AtomicBool::new(true),
            &mut |event| events.push(event),
        );
        assert!(matches!(
            events.as_slice(),
            [TextEvent::Done {
                total: 0,
                files: 0,
                truncated: false
            }]
        ));
    }
}
