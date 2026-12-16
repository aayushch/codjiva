//! Runs the formatter programs that are installed on this computer on
//! made-up files, through `codjiva_core::format`, and checks what they
//! change. A formatter that is not installed is skipped, and the test
//! prints its name, so a computer without the formatters still passes.

use codjiva_core::env::ShellEnv;
use codjiva_core::format::{Formatted, Formatters, Hunk};
use std::path::Path;

/// The environment the formatters are looked for in: the `PATH` and the
/// home folder of the process that runs the test.
fn env() -> ShellEnv {
    ShellEnv::from_vars(
        ["PATH", "HOME", "GOPATH", "GOBIN", "USERPROFILE"]
            .into_iter()
            .filter_map(|name| {
                std::env::var(name)
                    .ok()
                    .map(|value| (name.to_string(), value))
            }),
    )
}

/// True when the formatter `name` is installed. Prints that it is
/// skipped when it is not.
fn installed(formatters: &Formatters, name: &str) -> bool {
    let found = formatters
        .status(&env())
        .iter()
        .any(|family| family.formatters.iter().any(|one| one.name == name));
    if !found {
        println!("{name} is not installed, so it is skipped");
    }
    found
}

/// `text` after the changes `hunks` were made to its lines.
fn applied(text: &str, hunks: &[Hunk]) -> String {
    let mut lines: Vec<String> = text
        .trim_end_matches('\n')
        .split('\n')
        .map(String::from)
        .collect();
    for hunk in hunks.iter().rev() {
        lines.splice(hunk.at..hunk.at + hunk.removed, hunk.added.clone());
    }
    lines.join("\n") + "\n"
}

/// Formats `text` as the file `rel` of the folder `root`.
fn format(
    root: &Path,
    rel: &str,
    text: &str,
    lines: Option<(usize, usize)>,
    choice: Option<&str>,
) -> codjiva_core::error::Result<Formatted> {
    Formatters::new(root).format(&env(), rel, text, lines, choice)
}

#[test]
fn gofmt_formats_a_whole_file_and_reports_an_error_in_the_code() {
    let dir = tempfile::tempdir().unwrap();
    if !installed(&Formatters::new(dir.path()), "gofmt") {
        return;
    }
    let text = "package sample\n\nfunc  total( ) int{\n  x:=1\n  return x\n}\n";
    let done = format(dir.path(), "sample.go", text, None, None).unwrap();
    assert_eq!(done.formatter, "gofmt");
    assert!(!done.whole);
    assert_eq!(
        applied(text, &done.hunks),
        "package sample\n\nfunc total() int {\n\tx := 1\n\treturn x\n}\n"
    );
    // The first two lines are as they were, so no change names them.
    assert!(done.hunks.iter().all(|hunk| hunk.at >= 2));

    // A part of the file is asked for, and gofmt formats all of it.
    let part =
        format(dir.path(), "sample.go", text, Some((4, 4)), None).unwrap();
    assert!(part.whole);
    assert_eq!(part.hunks, done.hunks);

    // A text that is formatted already has no change.
    let again = applied(text, &done.hunks);
    let none = format(dir.path(), "sample.go", &again, None, None).unwrap();
    assert!(none.hunks.is_empty());

    let broken =
        format(dir.path(), "sample.go", "package x\nfunc (", None, None);
    let error = broken.unwrap_err();
    assert_eq!(error.code, "format_failed");
    assert!(error.message.starts_with("gofmt: "), "{}", error.message);
    assert!(error.message.contains("expected"), "{}", error.message);
}

#[test]
fn rustfmt_is_told_the_edition_of_the_package() {
    let dir = tempfile::tempdir().unwrap();
    if !installed(&Formatters::new(dir.path()), "rustfmt") {
        return;
    }
    std::fs::write(
        dir.path().join("Cargo.toml"),
        "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
    )
    .unwrap();
    std::fs::create_dir(dir.path().join("src")).unwrap();
    // `async fn` is not code of the edition 2015, which rustfmt takes
    // when it is told no edition.
    let text = "pub async fn total( )->i64{ 1 }\n";
    let done = format(dir.path(), "src/lib.rs", text, None, None).unwrap();
    assert_eq!(done.formatter, "rustfmt");
    assert_eq!(
        applied(text, &done.hunks),
        "pub async fn total() -> i64 {\n    1\n}\n"
    );
}

/// Two functions that no formatter leaves as they are, for the
/// formatters that can format a part of a file.
const TWO_C: &str = "int one( ){return 1;}\n\nint two( ){return 2;}\n";

#[test]
fn clang_format_formats_only_the_lines_it_is_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    if !installed(&Formatters::new(dir.path()), "clang-format") {
        return;
    }
    let all = format(dir.path(), "sample.c", TWO_C, None, None).unwrap();
    let whole = applied(TWO_C, &all.hunks);
    assert!(whole.contains("int one() { return 1; }"), "{whole}");
    assert!(whole.contains("int two() { return 2; }"), "{whole}");

    let part =
        format(dir.path(), "sample.c", TWO_C, Some((3, 3)), None).unwrap();
    assert!(!part.whole);
    let some = applied(TWO_C, &part.hunks);
    assert!(some.starts_with("int one( ){return 1;}\n"), "{some}");
    assert!(some.contains("int two() { return 2; }"), "{some}");
}

#[test]
fn prettier_formats_only_the_lines_it_is_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    if !installed(&Formatters::new(dir.path()), "prettier") {
        return;
    }
    let text = "function one( ){return 1}\n\nfunction two( ){return 2}\n";
    let all = format(dir.path(), "sample.ts", text, None, None).unwrap();
    let whole = applied(text, &all.hunks);
    assert!(
        whole.contains("function one() {\n  return 1;\n}"),
        "{whole}"
    );
    assert!(
        whole.contains("function two() {\n  return 2;\n}"),
        "{whole}"
    );

    let part =
        format(dir.path(), "sample.ts", text, Some((3, 3)), None).unwrap();
    assert!(!part.whole);
    let some = applied(text, &part.hunks);
    assert!(some.starts_with("function one( ){return 1}\n"), "{some}");
    assert!(some.contains("function two() {\n  return 2;\n}"), "{some}");
}

/// Prettier needs a plugin for Svelte, which is a package of a project. The
/// test runs in the folder of this repository, whose `.prettierrc.json`
/// names that plugin, and is skipped when `npm ci` was not run there.
#[test]
fn prettier_formats_a_svelte_file_as_a_whole_and_reports_its_errors() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    if !root.join("node_modules/prettier-plugin-svelte").is_dir()
        || !installed(&Formatters::new(&root), "prettier")
    {
        println!("the plugin for Svelte is not installed, so it is skipped");
        return;
    }
    let text = "<script>\n  let a=1\n</script>\n\n<p   id=\"x\" >{a}</p>\n";
    let neat = "<script>\n  let a = 1;\n</script>\n\n<p id=\"x\">{a}</p>\n";
    let all = format(&root, "ui/Sample.svelte", text, None, None).unwrap();
    assert!(!all.whole);
    assert_eq!(applied(text, &all.hunks), neat);

    // Some lines are asked for, and the whole file is formatted.
    let part =
        format(&root, "ui/Sample.svelte", text, Some((5, 5)), None).unwrap();
    assert!(part.whole);
    assert_eq!(applied(text, &part.hunks), neat);

    for broken in [
        "<script>\n  let a = ;\n</script>\n",
        "<p>a</p>\n\n<style>\n  p { color:\n</style>\n",
        "{#if a}\n",
    ] {
        let error =
            format(&root, "ui/Sample.svelte", broken, None, None).unwrap_err();
        assert_eq!(error.code, "format_failed", "{broken}");
    }
}

#[test]
fn ruff_and_black_format_only_the_lines_they_are_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    let text = "def one( ):\n    return  1\n\n\ndef two( ):\n    return  2\n";
    for name in ["ruff", "black"] {
        if !installed(&Formatters::new(dir.path()), name) {
            continue;
        }
        let all =
            format(dir.path(), "sample.py", text, None, Some(name)).unwrap();
        assert_eq!(all.formatter, name);
        assert_eq!(
            applied(text, &all.hunks),
            "def one():\n    return 1\n\n\ndef two():\n    return 2\n"
        );

        let part =
            format(dir.path(), "sample.py", text, Some((5, 6)), Some(name))
                .unwrap();
        assert!(!part.whole);
        assert_eq!(
            applied(text, &part.hunks),
            "def one( ):\n    return  1\n\n\ndef two():\n    return 2\n",
            "{name}"
        );
    }
}

#[test]
fn a_file_of_another_language_has_no_formatter() {
    let dir = tempfile::tempdir().unwrap();
    let error = format(dir.path(), "notes.txt", "x\n", None, None).unwrap_err();
    assert_eq!(error.code, "no_formatter");
}
