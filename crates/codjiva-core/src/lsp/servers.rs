//! Which language servers the app can use, and which of them are
//! installed on this computer.
//!
//! The app does not install a language server. The user installs one, and
//! [`detect`] finds it. A language server is looked for by the name of its
//! program, first in the folder of the workspace where a project keeps its
//! own tools, then in the folders of the `PATH` of the user's login shell.
//!
//! A program that is found is started once with an argument that makes it
//! print its version. A program that does not answer that is not used.
//! This matters for rust-analyzer: rustup puts a program of that name on
//! the `PATH` also when the real one is not installed, and that program
//! only prints an error. `svelteserver` cannot print its version, so the
//! version is read from the package it was installed with
//! ([`Probe::Package`]).

use crate::env::{run_capture, ShellEnv};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// How long a program gets to print its version. Each of the programs
/// that were tried answers in less than 0.2 seconds. A program that takes
/// longer than this is one that waits for input, and it is ended.
const PROBE_LIMIT: Duration = Duration::from_secs(5);

/// The languages one language server serves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Family {
    /// C and C++.
    Cpp,
    Rust,
    Go,
    /// TypeScript and JavaScript.
    Script,
    Python,
    Svelte,
}

impl Family {
    pub const ALL: [Family; 6] = [
        Family::Cpp,
        Family::Rust,
        Family::Go,
        Family::Script,
        Family::Python,
        Family::Svelte,
    ];

    /// The name of the languages, as the settings show it.
    pub fn label(self) -> &'static str {
        match self {
            Family::Cpp => "C and C++",
            Family::Rust => "Rust",
            Family::Go => "Go",
            Family::Script => "TypeScript and JavaScript",
            Family::Python => "Python",
            Family::Svelte => "Svelte",
        }
    }

    /// The family of the file at `path`, and the name the language server
    /// protocol has for the language of the file. Returns `None` for a
    /// file of another language.
    pub fn of(path: &str) -> Option<(Family, &'static str)> {
        let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
        let (_, ending) = name.rsplit_once('.')?;
        let ending = ending.to_ascii_lowercase();
        ENDINGS
            .iter()
            .find(|(known, _, _)| *known == ending)
            .map(|(_, family, language)| (*family, *language))
    }

    /// The endings of the names of the files whose changes on disk the
    /// server of this family is told about, with the dot. Empty for a
    /// server that is told of none.
    ///
    /// The list of the server for Svelte is the one it asks for when it
    /// is started.
    pub fn told_of(self) -> &'static [&'static str] {
        match self {
            Family::Svelte => &[
                ".ts", ".js", ".mts", ".mjs", ".cjs", ".cts", ".json",
                ".svelte",
            ],
            _ => &[],
        }
    }

    /// The endings of the names of the files this family serves, in
    /// small letters and without the dot.
    pub fn endings(self) -> Vec<&'static str> {
        ENDINGS
            .iter()
            .filter(|(_, family, _)| *family == self)
            .map(|(ending, _, _)| *ending)
            .collect()
    }
}

/// Every ending of a file name that has a language server: the ending in
/// small letters and without the dot, the family that serves the file,
/// and the name the language server protocol has for its language.
const ENDINGS: &[(&str, Family, &str)] = &[
    ("c", Family::Cpp, "c"),
    ("h", Family::Cpp, "cpp"),
    ("cc", Family::Cpp, "cpp"),
    ("cpp", Family::Cpp, "cpp"),
    ("cxx", Family::Cpp, "cpp"),
    ("hh", Family::Cpp, "cpp"),
    ("hpp", Family::Cpp, "cpp"),
    ("hxx", Family::Cpp, "cpp"),
    ("rs", Family::Rust, "rust"),
    ("go", Family::Go, "go"),
    ("ts", Family::Script, "typescript"),
    ("mts", Family::Script, "typescript"),
    ("cts", Family::Script, "typescript"),
    ("tsx", Family::Script, "typescriptreact"),
    ("js", Family::Script, "javascript"),
    ("mjs", Family::Script, "javascript"),
    ("cjs", Family::Script, "javascript"),
    ("jsx", Family::Script, "javascriptreact"),
    ("py", Family::Python, "python"),
    ("pyi", Family::Python, "python"),
    ("svelte", Family::Svelte, "svelte"),
];

/// A language server that is installed.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub family: Family,
    /// The name of the server, such as `clangd`.
    pub name: &'static str,
    pub program: PathBuf,
    /// The arguments that make the program talk on its standard input
    /// and output.
    pub args: Vec<String>,
    /// What the program printed as its version, cut to its first line.
    /// `None` for a program that cannot be asked.
    pub version: Option<String>,
}

/// How a program is asked for its version.
enum Probe {
    /// The program is started with these arguments.
    Own(&'static [&'static str]),
    /// A program of this name in the same folder is started with these
    /// arguments. `pyright-langserver` has no such argument itself, and
    /// `pyright` is installed beside it.
    Beside(&'static str, &'static [&'static str]),
    /// The program is not started. Its version is the one of the npm
    /// package of this name it belongs to (see [`package_version`]).
    /// `svelteserver` prints nothing, whatever its arguments are.
    Package(&'static str),
}

/// One program the app can use as the language server of a family.
struct Candidate {
    name: &'static str,
    program: &'static str,
    args: &'static [&'static str],
    probe: Probe,
    /// The lowest first number of the version the program must print, or
    /// 0 for any. `tsc` is a language server from version 7 on.
    least_major: u32,
}

/// The programs of each family, in the order they are tried. The first
/// one that is installed is used.
fn candidates(family: Family) -> &'static [Candidate] {
    const ANY: u32 = 0;
    match family {
        Family::Cpp => &[Candidate {
            name: "clangd",
            program: "clangd",
            args: &[],
            probe: Probe::Own(&["--version"]),
            least_major: ANY,
        }],
        Family::Rust => &[Candidate {
            name: "rust-analyzer",
            program: "rust-analyzer",
            args: &[],
            probe: Probe::Own(&["--version"]),
            least_major: ANY,
        }],
        Family::Go => &[Candidate {
            name: "gopls",
            program: "gopls",
            args: &[],
            probe: Probe::Own(&["version"]),
            least_major: ANY,
        }],
        Family::Script => &[
            // TypeScript 7 and later have a language server of their own.
            Candidate {
                name: "tsc",
                program: "tsc",
                args: &["--lsp", "--stdio"],
                probe: Probe::Own(&["--version"]),
                least_major: 7,
            },
            // TypeScript 6 and earlier are served by this program.
            Candidate {
                name: "typescript-language-server",
                program: "typescript-language-server",
                args: &["--stdio"],
                probe: Probe::Own(&["--version"]),
                least_major: ANY,
            },
        ],
        Family::Python => &[
            Candidate {
                name: "pyright",
                program: "pyright-langserver",
                args: &["--stdio"],
                probe: Probe::Beside("pyright", &["--version"]),
                least_major: ANY,
            },
            Candidate {
                name: "basedpyright",
                program: "basedpyright-langserver",
                args: &["--stdio"],
                probe: Probe::Beside("basedpyright", &["--version"]),
                least_major: ANY,
            },
            Candidate {
                name: "pylsp",
                program: "pylsp",
                args: &[],
                probe: Probe::Own(&["--version"]),
                least_major: ANY,
            },
        ],
        Family::Svelte => &[Candidate {
            name: "svelteserver",
            program: "svelteserver",
            args: &["--stdio"],
            probe: Probe::Package("svelte-language-server"),
            least_major: ANY,
        }],
    }
}

/// The folders that are searched for the programs of `family` before the
/// folders of `PATH`: where a project of the workspace at `root` keeps its
/// own tools, and where the tools of a language are installed when that
/// folder is often not on the `PATH`.
pub(crate) fn extra_folders(
    family: Family,
    root: &Path,
    env: &ShellEnv,
) -> Vec<PathBuf> {
    let home = env
        .get("HOME")
        .or_else(|| env.get("USERPROFILE"))
        .map(PathBuf::from);
    match family {
        Family::Script | Family::Svelte => {
            vec![root.join("node_modules").join(".bin")]
        }
        Family::Python => vec![
            root.join(".venv").join("bin"),
            root.join(".venv").join("Scripts"),
            root.join("venv").join("bin"),
            root.join("venv").join("Scripts"),
        ],
        // `go install` puts gopls in one of these folders.
        Family::Go => {
            let mut folders = Vec::new();
            if let Some(bin) = env.get("GOBIN") {
                folders.push(PathBuf::from(bin));
            }
            match env.get("GOPATH") {
                Some(paths) => folders.extend(
                    std::env::split_paths(paths).map(|path| path.join("bin")),
                ),
                None => folders.extend(home.map(|h| h.join("go").join("bin"))),
            }
            folders
        }
        Family::Cpp | Family::Rust => Vec::new(),
    }
}

/// The first number of a version in `text`, such as 7 for
/// `Version 7.0.2`.
fn major_of(text: &str) -> Option<u32> {
    let start = text.find(|c: char| c.is_ascii_digit())?;
    let digits: String = text[start..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

/// Starts `program` with `args` and returns the first line it prints, or
/// `None` when it cannot be started, ends with an error, prints nothing
/// or takes longer than [`PROBE_LIMIT`].
pub(crate) fn first_line(
    program: &Path,
    args: &[&str],
    env: &ShellEnv,
) -> Option<String> {
    let mut command = Command::new(program);
    command.args(args).env_clear().envs(env.vars());
    quiet(&mut command);
    let output = run_capture(&mut command, PROBE_LIMIT)?;
    let text = String::from_utf8_lossy(&output);
    let line = text.lines().find(|line| !line.trim().is_empty())?;
    Some(line.trim().chars().take(120).collect())
}

/// The version of the npm package `package` that the program at `program`
/// belongs to, or `None` when the package is not found.
///
/// npm makes the program a link into the package, so the package is above
/// the file the link leads to. On Windows, and with pnpm, the program is a
/// small script instead. The package is then beside the folder of the
/// script, for a package of a project, or in `node_modules` in that folder,
/// for one that is installed for the whole computer.
fn package_version(program: &Path, package: &str) -> Option<String> {
    let real = program.canonicalize().ok()?;
    let folder = program.parent()?;
    real.ancestors()
        .skip(1)
        .map(Path::to_path_buf)
        .chain(folder.parent().map(|above| above.join(package)))
        .chain([folder.join("node_modules").join(package)])
        .find_map(|place| {
            let text = std::fs::read_to_string(place.join("package.json"));
            let found: serde_json::Value =
                serde_json::from_str(&text.ok()?).ok()?;
            if found["name"] != package {
                return None;
            }
            found["version"].as_str().map(str::to_string)
        })
}

/// On Windows, keeps a program from opening a console window.
pub fn quiet(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    let _ = command;
}

/// The program `name` in `folder`, if it is there and can be run. On
/// Windows the file can have one of the endings of a program after its
/// name.
pub(crate) fn program_in(
    folder: &Path,
    name: &str,
    env: &ShellEnv,
) -> Option<PathBuf> {
    let endings: &[&str] = if cfg!(windows) {
        &["", ".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    endings
        .iter()
        .map(|ending| folder.join(format!("{name}{ending}")))
        .find_map(|file| env.find_program(&file.to_string_lossy()))
}

/// `candidate` as an installed language server, if the program at
/// `program` answers when it is asked for its version and the version is
/// not too old.
fn checked(
    family: Family,
    candidate: &Candidate,
    program: PathBuf,
    env: &ShellEnv,
) -> Option<Found> {
    let version = match candidate.probe {
        Probe::Own(args) => Some(first_line(&program, args, env)?),
        // The other program can be missing while the server works, so the
        // server is used without a version then.
        Probe::Beside(name, args) => program
            .parent()
            .and_then(|folder| program_in(folder, name, env))
            .and_then(|beside| first_line(&beside, args, env)),
        Probe::Package(name) => package_version(&program, name),
    };
    if candidate.least_major > 0 {
        let major = version.as_deref().and_then(major_of)?;
        if major < candidate.least_major {
            return None;
        }
    }
    Some(Found {
        family,
        name: candidate.name,
        program,
        args: candidate.args.iter().map(|arg| arg.to_string()).collect(),
        version,
    })
}

/// The language server of `family` that is installed, or `None`.
fn detect_one(family: Family, root: &Path, env: &ShellEnv) -> Option<Found> {
    let extra = extra_folders(family, root, env);
    candidates(family).iter().find_map(|candidate| {
        let programs = extra
            .iter()
            .filter_map(|folder| program_in(folder, candidate.program, env))
            .chain(env.find_program(candidate.program));
        programs
            .into_iter()
            .find_map(|program| checked(family, candidate, program, env))
    })
}

/// The language servers that are installed, one for each family that has
/// one. `root` is the folder of the workspace and `env` the environment
/// of the user's login shell.
///
/// It starts each program that is found once, so it belongs on a
/// background thread.
pub fn detect(root: &Path, env: &ShellEnv) -> Vec<Found> {
    Family::ALL
        .into_iter()
        .filter_map(|family| detect_one(family, root, env))
        .collect()
}

/// True when clangd can know how the file at `rel` is compiled: a file
/// named `compile_commands.json` or `compile_flags.txt` is in a folder
/// above the file, up to the folder `root` of the workspace, or in a
/// folder named `build` inside one of those. These are the places clangd
/// itself looks in.
///
/// Without such a file clangd guesses how the file is compiled. It then
/// reports the headers of the project as missing, and with them most
/// names of the file.
pub fn has_compile_commands(root: &Path, rel: &str) -> bool {
    let mut folder = root.join(rel);
    while folder.pop() {
        let here = ["compile_commands.json", "compile_flags.txt"]
            .iter()
            .any(|name| folder.join(name).is_file());
        if here || folder.join("build").join("compile_commands.json").is_file()
        {
            return true;
        }
        if folder == root {
            break;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_family_and_the_language_of_a_file_follow_its_ending() {
        assert_eq!(Family::of("src/a.c"), Some((Family::Cpp, "c")));
        assert_eq!(Family::of("src/a.HPP"), Some((Family::Cpp, "cpp")));
        assert_eq!(Family::of("a.rs"), Some((Family::Rust, "rust")));
        assert_eq!(Family::of("x/y.go"), Some((Family::Go, "go")));
        assert_eq!(
            Family::of("ui/App.tsx"),
            Some((Family::Script, "typescriptreact"))
        );
        assert_eq!(Family::of("a.mjs"), Some((Family::Script, "javascript")));
        assert_eq!(Family::of("a.pyi"), Some((Family::Python, "python")));
        assert_eq!(
            Family::of("ui/App.svelte"),
            Some((Family::Svelte, "svelte"))
        );
        // A module with runes is a TypeScript file.
        assert_eq!(
            Family::of("state/app.svelte.ts"),
            Some((Family::Script, "typescript"))
        );
        assert_eq!(Family::of("App.vue"), None);
        assert_eq!(Family::of("Makefile"), None);
        assert_eq!(Family::of("notes.md"), None);
    }

    #[test]
    fn the_first_number_of_a_version_is_read() {
        assert_eq!(major_of("Version 7.0.2"), Some(7));
        assert_eq!(major_of("6.1.0"), Some(6));
        assert_eq!(major_of("rust-analyzer 1.100.1 (20ddd0171)"), Some(1));
        assert_eq!(major_of("no number"), None);
    }

    #[test]
    fn compile_commands_are_found_above_a_file_and_in_a_build_folder() {
        let dir = tempfile_dir("lsp-compile-commands");
        std::fs::create_dir_all(dir.join("src/deep")).unwrap();
        std::fs::create_dir_all(dir.join("lib/build")).unwrap();
        std::fs::write(dir.join("src/deep/a.cpp"), "").unwrap();
        std::fs::write(dir.join("lib/b.cpp"), "").unwrap();
        assert!(!has_compile_commands(&dir, "src/deep/a.cpp"));
        std::fs::write(dir.join("lib/build/compile_commands.json"), "[]")
            .unwrap();
        assert!(has_compile_commands(&dir, "lib/b.cpp"));
        assert!(!has_compile_commands(&dir, "src/deep/a.cpp"));
        std::fs::write(dir.join("compile_flags.txt"), "").unwrap();
        assert!(has_compile_commands(&dir, "src/deep/a.cpp"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_version_of_a_package_is_found_from_its_program() {
        let dir = tempfile_dir("lsp-package-version");
        let modules = dir.join("node_modules");
        let package = modules.join("sample-server");
        std::fs::create_dir_all(package.join("bin")).unwrap();
        std::fs::create_dir_all(modules.join(".bin")).unwrap();
        std::fs::write(
            package.join("package.json"),
            r#"{ "name": "sample-server", "version": "1.2.3" }"#,
        )
        .unwrap();
        // Another package above the program is not taken for it.
        std::fs::write(
            dir.join("package.json"),
            r#"{ "name": "project", "version": "9.9.9" }"#,
        )
        .unwrap();
        let version =
            |program: &Path| package_version(program, "sample-server");

        let file = package.join("bin").join("server.js");
        std::fs::write(&file, "").unwrap();
        assert_eq!(version(&file).as_deref(), Some("1.2.3"));

        // The program is a script in `.bin`, and one in the folder that
        // has `node_modules`.
        for script in [modules.join(".bin/sample"), dir.join("sample")] {
            std::fs::write(&script, "").unwrap();
            assert_eq!(version(&script).as_deref(), Some("1.2.3"));
        }
        assert_eq!(package_version(&file, "other-server"), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// An empty folder for one test, in the folder for temporary files.
    fn tempfile_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join(format!("codjiva-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }
}
