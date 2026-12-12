//! Which parts of the changed lines of a file differ between two versions.
//!
//! Git says which lines of a file changed (see `git_diff.rs`). The diff
//! view colours those lines. This module says which characters inside
//! those lines are different, so that the view can draw them in a stronger
//! colour and the reader sees what was changed in a line that is mostly
//! the same.
//!
//! How it is worked out. Each run of changed lines that has lines in both
//! versions is cut into pieces: a word, a run of spaces and tabs, or one
//! other character. The pieces of the old lines are compared with the
//! pieces of the new lines, and the pieces that are in one version only are
//! the result. A run of changed lines that has lines in one version only
//! gets nothing, because all of it is new or all of it is gone.
//!
//! Positions. A line is counted from 1. A column is counted from 0 in
//! UTF-16 code units, which is how the interface indexes the text of a
//! line. Lines are split at line feeds only, as the interface splits them.

use crate::git_diff::Hunk;
use serde::Serialize;
use std::collections::HashMap;

/// The pieces of one run of changed lines are compared only while the two
/// versions of the run are at most this many pieces apart. How far apart
/// they are is the number of pieces to take out of the old lines plus the
/// number of pieces to put into the new lines. A run that is further apart
/// gets no marks and is drawn as changed lines only.
///
/// The time one run can take grows with the square of this number and does
/// not grow with the size of the run, so the number bounds the time for a
/// whole file. The slowest file is one of 2 MB, the largest the app
/// compares, in which every run of changed lines is just this far apart.
/// Measured on such a file in an optimised build on a laptop
/// (`the_slowest_file_is_compared_in_bounded_time`, run with `--ignored`),
/// the whole file took 125 ms with 250, 181 ms with 500, 314 ms with 1000
/// and 721 ms with 2000. The work is done on a background thread.
pub const EDITS_MAX: usize = 1000;

/// The parts of the changed lines that differ, for each version.
///
/// Each list holds three numbers for every part: the line, the column of
/// its first character and the column after its last character. The parts
/// are in the order of the file, and no two parts of a line touch or
/// overlap.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Words {
    /// The parts of the old version that the new version does not have.
    pub old: Vec<u32>,
    /// The parts of the new version that the old version does not have.
    pub new: Vec<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// Letters, digits and underscores.
    Word,
    /// Spaces, tabs and other white space.
    Space,
    /// One character that is neither.
    Other,
}

/// One piece of a line. `id` is the same number for two pieces with the
/// same text.
#[derive(Debug, Clone, Copy)]
struct Piece {
    line: u32,
    start: u32,
    end: u32,
    kind: Kind,
    id: u32,
}

fn kind_of(c: char) -> Kind {
    if c.is_alphanumeric() || c == '_' {
        Kind::Word
    } else if c.is_whitespace() {
        Kind::Space
    } else {
        Kind::Other
    }
}

/// The lines of `text`, split at line feeds. A line feed at the end of the
/// text ends the last line and does not start an empty one.
fn lines_of(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.strip_suffix('\n')
        .unwrap_or(text)
        .split('\n')
        .collect()
}

/// Cuts `lines` into pieces. `first` is the number of the first line. A
/// carriage return at the end of a line is the line's ending, not its
/// text, and is left out.
fn pieces_of<'a>(
    lines: &[&'a str],
    first: u32,
    ids: &mut HashMap<&'a str, u32>,
) -> Vec<Piece> {
    let mut pieces = Vec::new();
    for (at, line) in lines.iter().enumerate() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let mut column = 0u32;
        let mut chars = line.char_indices().peekable();
        while let Some((from, c)) = chars.next() {
            let kind = kind_of(c);
            let start = column;
            let mut to = from + c.len_utf8();
            column += c.len_utf16() as u32;
            if kind != Kind::Other {
                while let Some(&(next_from, next)) = chars.peek() {
                    if kind_of(next) != kind {
                        break;
                    }
                    to = next_from + next.len_utf8();
                    column += next.len_utf16() as u32;
                    chars.next();
                }
            }
            let next_id = ids.len() as u32;
            let id = *ids.entry(&line[from..to]).or_insert(next_id);
            pieces.push(Piece {
                line: first + at as u32,
                start,
                end: column,
                kind,
                id,
            });
        }
    }
    pieces
}

/// The pairs of positions at which `a` and `b` hold the same number, for
/// the longest list of such pairs that keeps the order of both. Returns
/// `None` when `a` and `b` are more than `EDITS_MAX` apart.
///
/// The numbers the two share at their start and at their end are paired
/// first. The rest is compared with the method of Myers, which looks for
/// the shortest way from `a` to `b` one edit at a time.
fn pairs_of(a: &[u32], b: &[u32]) -> Option<Vec<(usize, usize)>> {
    let mut head = 0;
    while head < a.len() && head < b.len() && a[head] == b[head] {
        head += 1;
    }
    let mut tail = 0;
    while tail < a.len() - head
        && tail < b.len() - head
        && a[a.len() - 1 - tail] == b[b.len() - 1 - tail]
    {
        tail += 1;
    }
    let mid_a = &a[head..a.len() - tail];
    let mid_b = &b[head..b.len() - tail];
    let middle = middle_pairs(mid_a, mid_b)?;

    let mut pairs = Vec::with_capacity(head + middle.len() + tail);
    pairs.extend((0..head).map(|at| (at, at)));
    pairs.extend(middle.into_iter().map(|(i, j)| (head + i, head + j)));
    pairs
        .extend((0..tail).map(|at| (a.len() - tail + at, b.len() - tail + at)));
    Some(pairs)
}

/// The work of `pairs_of` for the part between the shared start and the
/// shared end.
fn middle_pairs(a: &[u32], b: &[u32]) -> Option<Vec<(usize, usize)>> {
    let (n, m) = (a.len() as isize, b.len() as isize);
    if n == 0 || m == 0 {
        return if (n + m) as usize <= EDITS_MAX {
            Some(Vec::new())
        } else {
            None
        };
    }
    let most = ((n + m) as usize).min(EDITS_MAX) as isize;
    // `reached[k + most]` is how far into `a` the best way with the edits
    // made so far has come on the diagonal `k`, where `k` is the position
    // in `a` less the position in `b`.
    let mut reached = vec![0isize; 2 * most as usize + 2];
    // `steps[d]` is `reached` as it was before the edit number `d`, for the
    // diagonals `-d` to `d`.
    let mut steps: Vec<Vec<isize>> = Vec::new();
    let mut found = None;
    'search: for d in 0..=most {
        steps.push(reached[(most - d) as usize..=(most + d) as usize].to_vec());
        let mut k = -d;
        while k <= d {
            let at = (k + most) as usize;
            let down = k == -d || (k != d && reached[at - 1] < reached[at + 1]);
            let mut x = if down {
                reached[at + 1]
            } else {
                reached[at - 1] + 1
            };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            reached[at] = x;
            if x >= n && y >= m {
                found = Some(d);
                break 'search;
            }
            k += 2;
        }
    }
    let last = found?;

    // Walks back from the end of both lists to their start, one edit at a
    // time, and collects the pairs passed on the way.
    let mut pairs = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (1..=last).rev() {
        let before = &steps[d as usize];
        // `before` holds the diagonals `-d` to `d`, so the diagonal `k` is
        // at position `k + d`.
        let k = x - y;
        let down = k == -d
            || (k != d
                && before[(k - 1 + d) as usize] < before[(k + 1 + d) as usize]);
        let from_k = if down { k + 1 } else { k - 1 };
        let from_x = before[(from_k + d) as usize];
        let from_y = from_x - from_k;
        let (after_x, after_y) = if down {
            (from_x, from_y + 1)
        } else {
            (from_x + 1, from_y)
        };
        while x > after_x && y > after_y {
            x -= 1;
            y -= 1;
            pairs.push((x as usize, y as usize));
        }
        x = from_x;
        y = from_y;
    }
    while x > 0 && y > 0 {
        x -= 1;
        y -= 1;
        pairs.push((x as usize, y as usize));
    }
    pairs.reverse();
    Some(pairs)
}

/// True when the piece at position `at` of `pieces` is the first piece of
/// its line.
fn starts_line(pieces: &[Piece], at: usize) -> bool {
    at == 0 || pieces[at - 1].line != pieces[at].line
}

/// Moves stretches of unpaired pieces back to the start of a line where
/// that changes nothing else, and returns the pairs that result.
///
/// The comparison pairs equal pieces as early as it can. When a whole line
/// was removed, it therefore pairs the indentation of the removed line
/// with the indentation of the line that stayed, and leaves the
/// indentation of the line that stayed unpaired. The same pieces are
/// unpaired when the stretch is moved back by one piece: the stretch then
/// starts at the indentation of the removed line and ends in front of the
/// indentation of the line that stayed. So the marks cover the removed
/// line from its first character.
///
/// A stretch can be moved back by one piece when the piece in front of it
/// is paired and equals the last piece of the stretch. It is moved back as
/// far as the last position at which it starts a line, and not at all when
/// there is no such position. This is done for the stretches of `old` and
/// for the stretches of `new`.
fn moved_to_line_starts(
    pairs: Vec<(usize, usize)>,
    old: &[Piece],
    new: &[Piece],
) -> Vec<(usize, usize)> {
    let mut partner_of_old: Vec<Option<usize>> = vec![None; old.len()];
    let mut partner_of_new: Vec<Option<usize>> = vec![None; new.len()];
    for (i, j) in pairs {
        partner_of_old[i] = Some(j);
        partner_of_new[j] = Some(i);
    }
    move_back(old, &mut partner_of_old, &mut partner_of_new);
    move_back(new, &mut partner_of_new, &mut partner_of_old);
    partner_of_old
        .iter()
        .enumerate()
        .filter_map(|(i, partner)| partner.map(|j| (i, j)))
        .collect()
}

/// Does the work of `moved_to_line_starts` for the stretches of one
/// version. `pieces` are the pieces of that version, `partner[at]` is the
/// position of the piece of the other version that the piece at `at` is
/// paired with, and `partner_back` is the same from the other version.
fn move_back(
    pieces: &[Piece],
    partner: &mut [Option<usize>],
    partner_back: &mut [Option<usize>],
) {
    let mut end = pieces.len();
    while end > 0 {
        if partner[end - 1].is_some() {
            end -= 1;
            continue;
        }
        // The stretch of unpaired pieces is `start..end`.
        let mut start = end - 1;
        while start > 0 && partner[start - 1].is_none() {
            start -= 1;
        }
        // How far the stretch can be moved back, and the furthest of those
        // moves after which it starts a line.
        let mut moved = 0;
        let mut best = 0;
        while start > moved
            && partner[start - moved - 1].is_some()
            && pieces[start - moved - 1].id == pieces[end - moved - 1].id
        {
            moved += 1;
            if starts_line(pieces, start - moved) {
                best = moved;
            }
        }
        for step in 1..=best {
            let other = partner[start - step].take();
            partner[end - step] = other;
            if let Some(other) = other {
                partner_back[other] = Some(end - step);
            }
        }
        end = start - best;
    }
}

/// For one run of changed lines, says which pieces of the old lines and of
/// the new lines are in one version only. `old` and `new` are the pieces
/// that are compared, in the order of the file. Returns `None` when the
/// run gets no marks:
///   - the two versions are more than `EDITS_MAX` apart;
///   - they have no word in common, so everything would be marked.
fn changed_of(old: &[Piece], new: &[Piece]) -> Option<(Vec<bool>, Vec<bool>)> {
    let a: Vec<u32> = old.iter().map(|piece| piece.id).collect();
    let b: Vec<u32> = new.iter().map(|piece| piece.id).collect();
    let pairs = moved_to_line_starts(pairs_of(&a, &b)?, old, new);

    let mut old_changed = vec![true; old.len()];
    let mut new_changed = vec![true; new.len()];
    let mut shares_word = false;
    // The pairs come in runs: pieces that follow each other in both
    // versions. A run with changes on both of its sides is kept as
    // unchanged only when it holds a word. Without this rule, a comma or a
    // bracket that two unrelated lines happen to share would stay unmarked
    // in the middle of marked text.
    let mut from = 0;
    while from < pairs.len() {
        let mut to = from + 1;
        while to < pairs.len()
            && pairs[to].0 == pairs[to - 1].0 + 1
            && pairs[to].1 == pairs[to - 1].1 + 1
        {
            to += 1;
        }
        let run = &pairs[from..to];
        let has_word = run.iter().any(|(i, _)| old[*i].kind == Kind::Word);
        let at_start = run[0] == (0, 0);
        let at_end = run[run.len() - 1] == (old.len() - 1, new.len() - 1);
        if has_word || at_start || at_end {
            for (i, j) in run {
                old_changed[*i] = false;
                new_changed[*j] = false;
            }
        }
        shares_word |= has_word;
        from = to;
    }
    if !shares_word {
        return None;
    }
    Some((old_changed, new_changed))
}

/// Adds the changed pieces of one version to `out`, as parts of lines.
/// `pieces` are all pieces of the lines, and `compared` are the positions
/// in `pieces` of the ones that were compared, with `changed` saying which
/// of those are in this version only. Changed pieces that follow each other
/// on a line become one part. A piece that was not compared, which is
/// white space while it is ignored, joins the changed pieces on its two
/// sides into one part.
fn add_parts(
    out: &mut Vec<u32>,
    pieces: &[Piece],
    compared: &[usize],
    changed: &[bool],
) {
    let mut is_changed = vec![false; pieces.len()];
    for (at, piece) in compared.iter().enumerate() {
        is_changed[*piece] = changed[at];
    }
    // The part that is being built: its line, its start and its end.
    let mut open: Option<(u32, u32, u32)> = None;
    for (at, piece) in pieces.iter().enumerate() {
        if !is_changed[at] {
            let skipped = compared.binary_search(&at).is_err();
            let same_line = open.is_some_and(|part| part.0 == piece.line);
            if skipped && same_line {
                continue;
            }
            if let Some((line, start, end)) = open.take() {
                out.extend([line, start, end]);
            }
            continue;
        }
        match &mut open {
            Some(part) if part.0 == piece.line => part.2 = piece.end,
            _ => {
                if let Some((line, start, end)) = open.take() {
                    out.extend([line, start, end]);
                }
                open = Some((piece.line, piece.start, piece.end));
            }
        }
    }
    if let Some((line, start, end)) = open {
        out.extend([line, start, end]);
    }
}

/// The parts of the changed lines that differ between `old_text` and
/// `new_text`. `hunks` are the runs of changed lines, as git reported them
/// for these two texts. With `ignore_whitespace`, spaces and tabs are not
/// compared, as git did not compare them when it made `hunks`.
pub fn words_of(
    old_text: &str,
    new_text: &str,
    hunks: &[Hunk],
    ignore_whitespace: bool,
) -> Words {
    let old_lines = lines_of(old_text);
    let new_lines = lines_of(new_text);
    let mut words = Words::default();
    for hunk in hunks {
        if hunk.old_lines == 0 || hunk.new_lines == 0 {
            continue;
        }
        let old_from = hunk.old_start as usize - 1;
        let new_from = hunk.new_start as usize - 1;
        let old_to = (old_from + hunk.old_lines as usize).min(old_lines.len());
        let new_to = (new_from + hunk.new_lines as usize).min(new_lines.len());
        if old_from >= old_to || new_from >= new_to {
            continue;
        }
        let mut ids = HashMap::new();
        let old =
            pieces_of(&old_lines[old_from..old_to], hunk.old_start, &mut ids);
        let new =
            pieces_of(&new_lines[new_from..new_to], hunk.new_start, &mut ids);
        let compared = |pieces: &[Piece]| -> Vec<usize> {
            (0..pieces.len())
                .filter(|at| {
                    !ignore_whitespace || pieces[*at].kind != Kind::Space
                })
                .collect()
        };
        let old_at = compared(&old);
        let new_at = compared(&new);
        let old_compared: Vec<Piece> =
            old_at.iter().map(|at| old[*at]).collect();
        let new_compared: Vec<Piece> =
            new_at.iter().map(|at| new[*at]).collect();
        let Some((old_changed, new_changed)) =
            changed_of(&old_compared, &new_compared)
        else {
            continue;
        };
        add_parts(&mut words.old, &old, &old_at, &old_changed);
        add_parts(&mut words.new, &new, &new_at, &new_changed);
    }
    words
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    /// One run of changed lines that covers all of both texts.
    fn all(old: &str, new: &str) -> Vec<Hunk> {
        vec![Hunk {
            old_start: 1,
            old_lines: lines_of(old).len() as u32,
            new_start: 1,
            new_lines: lines_of(new).len() as u32,
        }]
    }

    /// The marked text of each version, with `|` between two parts.
    fn marked(old: &str, new: &str, ignore: bool) -> (String, String) {
        let words = words_of(old, new, &all(old, new), ignore);
        let text_of = |text: &str, parts: &[u32]| {
            let lines = lines_of(text);
            parts
                .chunks(3)
                .map(|part| {
                    let line: Vec<u16> =
                        lines[part[0] as usize - 1].encode_utf16().collect();
                    String::from_utf16_lossy(
                        &line[part[1] as usize..part[2] as usize],
                    )
                })
                .collect::<Vec<_>>()
                .join("|")
        };
        (text_of(old, &words.old), text_of(new, &words.new))
    }

    #[test]
    fn a_changed_word_is_marked_in_both_versions() {
        let (old, new) = marked(
            "total = count(batch, 3);\n",
            "total = count(batch, 30);\n",
            false,
        );
        assert_eq!((old.as_str(), new.as_str()), ("3", "30"));
    }

    #[test]
    fn text_added_over_several_lines_is_marked_in_the_new_version_only() {
        // The old line is the start of the new text, up to its full stop.
        let (old, new) = marked(
            "- see `Meter.go:3` and `Gauge.go:7`.\n",
            "- see `Meter.go:3` and `Gauge.go:7`, then\n  open `Dial.go:1` \
             for the limit, where\n  the unit is set.\n",
            false,
        );
        assert_eq!(old, "");
        assert_eq!(
            new,
            ", then|  open `Dial.go:1` for the limit, where|  the unit is set"
        );
    }

    #[test]
    fn a_removed_line_is_marked_from_its_first_character() {
        // The first old line is gone and the second one changed its last
        // word. Both old lines start with a tab.
        let (old, new) = marked(
            "\tlimit := 3\n\treturn gauge(level, limit)\n",
            "\treturn gauge(level, 30)\n",
            false,
        );
        assert_eq!(old, "\tlimit := 3|limit");
        assert_eq!(new, "30");
        // The same for a line that was added.
        let (old, new) = marked(
            "\treturn gauge(level, 30)\n",
            "\tlimit := 3\n\treturn gauge(level, limit)\n",
            false,
        );
        assert_eq!(old, "30");
        assert_eq!(new, "\tlimit := 3|limit");
    }

    #[test]
    fn two_changes_in_one_line_are_two_parts() {
        let (old, new) = marked(
            "send(order, retries, timeout);\n",
            "send(batch, retries, deadline);\n",
            false,
        );
        assert_eq!(old, "order|timeout");
        assert_eq!(new, "batch|deadline");
    }

    #[test]
    fn each_line_of_a_run_keeps_its_own_change() {
        let (old, new) = marked(
            "item.add(1);\nitem.add(1);\nitem.add(1);\n",
            "item.add(2);\nitem.add(2);\nitem.add(2);\n",
            false,
        );
        assert_eq!(old, "1|1|1");
        assert_eq!(new, "2|2|2");
    }

    #[test]
    fn punctuation_between_two_changes_is_marked_with_them() {
        let (old, new) = marked("f(a, b)\n", "f(c, d)\n", false);
        assert_eq!((old.as_str(), new.as_str()), ("a, b", "c, d"));
    }

    #[test]
    fn lines_without_a_common_word_get_no_marks() {
        let (old, new) =
            marked("return fallback;\n", "throw new Error();\n", false);
        assert_eq!((old.as_str(), new.as_str()), ("", ""));
    }

    #[test]
    fn a_change_of_indentation_is_marked_unless_white_space_is_ignored() {
        let (old, new) = marked("  flush();\n", "      flush();\n", false);
        assert_eq!((old.as_str(), new.as_str()), ("  ", "      "));
        // With white space ignored, git reports such a line as changed only
        // when something else changed in it too.
        let (old, new) =
            marked("  flush(now);\n", "      flush(later);\n", true);
        assert_eq!((old.as_str(), new.as_str()), ("now", "later"));
    }

    #[test]
    fn ignored_white_space_between_two_changed_words_joins_them() {
        let (old, new) =
            marked("wait(for the reader);\n", "wait(until it stops);\n", true);
        assert_eq!(old, "for the reader");
        assert_eq!(new, "until it stops");
    }

    #[test]
    fn columns_count_utf16_code_units() {
        let old = "say(\"😀 hello\", one);\n";
        let new = "say(\"😀 hello\", two);\n";
        let words = words_of(old, new, &all(old, new), false);
        // The emoji is two code units, so `one` starts at column 16.
        assert_eq!(words.old, vec![1, 16, 19]);
        assert_eq!(words.new, vec![1, 16, 19]);
    }

    #[test]
    fn a_carriage_return_at_the_end_of_a_line_is_never_marked() {
        let (old, new) = marked("limit = 4;\r\n", "limit = 8;\n", false);
        assert_eq!((old.as_str(), new.as_str()), ("4", "8"));
    }

    #[test]
    fn a_run_with_lines_in_one_version_only_gets_no_marks() {
        let hunks = vec![Hunk {
            old_start: 1,
            old_lines: 0,
            new_start: 2,
            new_lines: 1,
        }];
        let words = words_of("a\nb\n", "a\nnew\nb\n", &hunks, false);
        assert_eq!(words, Words::default());
    }

    #[test]
    fn a_run_that_is_too_far_apart_gets_no_marks() {
        // Each line shares its first word with the other version and has
        // one word of its own, so the two are 2 pieces apart for each line.
        let old: String =
            (0..EDITS_MAX).map(|at| format!("keep old{at}\n")).collect();
        let new: String =
            (0..EDITS_MAX).map(|at| format!("keep new{at}\n")).collect();
        let words = words_of(&old, &new, &all(&old, &new), false);
        assert_eq!(words, Words::default());
        // Half as many lines are within the bound.
        let half = |text: &str| {
            text.lines()
                .take(EDITS_MAX / 4)
                .collect::<Vec<_>>()
                .join("\n")
        };
        let (old, new) = (half(&old), half(&new));
        let words = words_of(&old, &new, &all(&old, &new), false);
        assert_eq!(words.old.len(), 3 * EDITS_MAX / 4);
    }

    /// Two versions of a file of about 2 MB in which every run of changed
    /// lines is as far apart as `EDITS_MAX` allows, which is the most work
    /// a file of that size can ask for. Run with `--ignored` and
    /// `--nocapture` to see the time.
    #[test]
    #[ignore]
    fn the_slowest_file_is_compared_in_bounded_time() {
        let per_run = EDITS_MAX / 2 - 2;
        let mut old = String::new();
        let mut new = String::new();
        let mut hunks = Vec::new();
        let mut line = 1;
        let mut run = 0;
        while old.len() < 2_000_000 {
            for at in 0..per_run {
                old.push_str(&format!("keep{run} o{run}x{at}\n"));
                new.push_str(&format!("keep{run} n{run}x{at}\n"));
            }
            hunks.push(Hunk {
                old_start: line,
                old_lines: per_run as u32,
                new_start: line,
                new_lines: per_run as u32,
            });
            old.push_str("same\n");
            new.push_str("same\n");
            line += per_run as u32 + 1;
            run += 1;
        }
        let started = Instant::now();
        let words = words_of(&old, &new, &hunks, false);
        let took = started.elapsed();
        println!(
            "{} runs, {} bytes, {} parts, {:?}",
            hunks.len(),
            old.len(),
            words.old.len() / 3,
            took
        );
        assert!(!words.old.is_empty());
    }
}
