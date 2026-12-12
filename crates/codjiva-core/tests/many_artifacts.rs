//! A folder in which every file has a film stays cheap to work in.
//!
//! The test makes such a folder and then does what a busy day does to it:
//! every file changes at once, as after a checkout of another branch, a
//! file is written to over and over, artifacts are opened, and a job
//! records a new version. It counts the source files the app reads
//! (`Workspace::files_hashed`) and fails when a file is read for something
//! that does not need it, or more than once for one change.

use codjiva_core::artifacts::{
    self, AgentRecord, ArtifactKind, Manifest, ValidationRecord, SCHEMA_VERSION,
};
use codjiva_core::relocate;
use codjiva_core::threads;
use codjiva_core::watch::Changes;
use codjiva_core::workspace::Workspace;
use std::collections::BTreeMap;
use std::path::Path;
use std::time::{Duration, Instant};

const FILES: usize = 400;
const SOURCES_EACH: usize = 5;

fn rel_of(i: usize) -> String {
    format!("src/d{:02}/f{i:04}.go", i / 20)
}

/// The text of file `i`. Another `variant` gives another text of the same
/// length. `longer` adds a line.
fn text_of(i: usize, variant: usize, longer: bool) -> String {
    let more = if longer { "// more\n" } else { "" };
    format!("package d\n\nfunc F{i}() int {{\n\treturn {variant}\n}}\n{more}")
}

/// The files that the film of file `i` was made from, in a folder of
/// `files` files.
fn sources_in(i: usize, files: usize) -> Vec<String> {
    (0..SOURCES_EACH).map(|k| rel_of((i + k) % files)).collect()
}

/// The files that the film of file `i` was made from.
fn sources_of(i: usize) -> Vec<String> {
    sources_in(i, FILES)
}

/// Records a version of the film of file `i`, made from the files as they
/// are now.
fn record(ws: &Workspace, i: usize, version: u32) -> String {
    record_in(ws, i, version, FILES)
}

/// As `record`, in a folder of `files` files.
fn record_in(ws: &Workspace, i: usize, version: u32, files: usize) -> String {
    let subject = vec![rel_of(i)];
    let id = artifacts::artifact_id(ArtifactKind::Film, &subject);
    let sources: BTreeMap<String, String> = sources_in(i, files)
        .into_iter()
        .map(|path| {
            let hash = ws.hash_file(&path).expect("the file is there");
            (path, hash)
        })
        .collect();
    let manifest = Manifest {
        schema_version: SCHEMA_VERSION,
        artifact_id: id.clone(),
        version,
        kind: ArtifactKind::Film,
        title: format!("Film {i:04}"),
        subject,
        companions: Vec::new(),
        source_sizes: artifacts::sizes_of(ws, &sources),
        sources,
        instructions: String::new(),
        agent: AgentRecord::default(),
        prompt_version: "1.0.0".into(),
        runtime_version: "1.0.0".into(),
        duration_sec: Some(60.0),
        chapters: Vec::new(),
        ports: Vec::new(),
        validation: ValidationRecord::default(),
        created_at: "2026-12-01T10:00:00Z".into(),
        parent: None,
        feedback: None,
        cost_usd: None,
        form: None,
        parts: Vec::new(),
        joins: Vec::new(),
        scope: None,
    };
    std::fs::create_dir_all(artifacts::version_dir(ws, &id, version).unwrap())
        .unwrap();
    artifacts::commit_version(ws, &manifest).unwrap();
    id
}

fn wait_until(what: &str, done: impl Fn() -> bool) {
    let began = Instant::now();
    while !done() {
        assert!(began.elapsed() < Duration::from_secs(20), "{what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn write_all(root: &Path, variant: usize) {
    for i in 0..FILES {
        // Every second file gets another length, the others another text
        // of the same length.
        let text = text_of(i, variant, variant > 0 && i % 2 == 0);
        std::fs::write(root.join(rel_of(i)), text).unwrap();
    }
}

#[test]
fn a_folder_full_of_films_reads_a_source_file_only_when_it_must() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for i in 0..FILES {
        std::fs::create_dir_all(root.join(rel_of(i)).parent().unwrap())
            .unwrap();
    }
    write_all(root, 0);
    std::fs::write(root.join("build.log"), "started\n").unwrap();
    let ids: Vec<String> = {
        let ws = Workspace::open(root).unwrap();
        (0..FILES).map(|i| record(&ws, i, 1)).collect()
    };

    // The folder is opened. Listing the films reads no source file.
    let ws = Workspace::open(root).unwrap();
    ws.start_indexing();
    wait_until("the files are listed", || {
        ws.index_complete() && ws.nav().is_ready()
    });
    let listed = ws.indexed_files();
    assert_eq!(artifacts::list(&ws).len(), FILES);
    assert_eq!(ws.files_hashed(), 0);

    // Every file changes at once. Nothing is read for that: the list still
    // says what was last found for each film.
    write_all(root, 7);
    assert!(artifacts::list(&ws).iter().all(|film| !film.stale));
    assert_eq!(ws.files_hashed(), 0);

    // A file is written to over and over, and a file is added without a
    // report of new names. The files are not listed again, and no source
    // file is read.
    std::fs::write(root.join("unlisted.txt"), "x\n").unwrap();
    for round in 0..200 {
        std::fs::write(root.join("build.log"), format!("line {round}\n"))
            .unwrap();
        ws.files_changed(&Changes {
            dirs: vec![String::new()],
            paths: vec!["build.log".into()],
            entries_changed: false,
        });
    }
    assert_eq!(ws.indexed_files(), listed);
    assert_eq!(ws.files_hashed(), 0);

    // A text selection asks for the scopes of a file. No file is read.
    assert!(threads::scopes_of_file(&ws, &rel_of(3)).is_empty());
    assert_eq!(ws.files_hashed(), 0);

    // One film is opened. Its sources with another length are seen to
    // have changed without being read. The others are read once.
    let same_length = |i: usize| {
        (0..SOURCES_EACH)
            .filter(|k| (i + k) % FILES % 2 == 1)
            .count() as u64
    };
    let film = artifacts::check(&ws, &ids[10]).unwrap();
    assert_eq!(film.stale_sources, sources_of(10));
    assert_eq!(ws.files_hashed(), same_length(10));
    artifacts::check(&ws, &ids[10]).unwrap();
    assert_eq!(ws.files_hashed(), same_length(10));

    // Every film is opened. A file is a source of five films and is still
    // read at most once.
    for id in &ids {
        assert!(artifacts::check(&ws, id).unwrap().stale);
    }
    assert_eq!(ws.files_hashed(), (FILES / 2) as u64);
    assert!(artifacts::list(&ws).iter().all(|film| film.stale));

    // A job records a new version of one film. Only that film is looked
    // at. Its three sources with another length were never read, and are
    // read once now, so that their sizes can be recorded.
    let read = ws.files_hashed();
    record(&ws, 20, 2);
    let stale = artifacts::list(&ws).iter().filter(|f| f.stale).count();
    assert_eq!(stale, FILES - 1);
    let read = read + SOURCES_EACH as u64 - same_length(20);
    assert_eq!(ws.files_hashed(), read);

    // The files go back to what the films were made from. A film that is
    // opened is found current again.
    write_all(root, 0);
    assert!(!artifacts::check(&ws, &ids[10]).unwrap().stale);
    assert_eq!(ws.files_hashed(), read + SOURCES_EACH as u64);
}

/// Makes a folder in which every file has a film, and keeps it. The
/// self-check of the real app measures in such a folder how long the
/// window pauses while every file changes (`STORM=1 scripts/selfcheck.sh`).
///
/// It only runs when the environment variable `CODJIVA_STORM_DIR` names
/// the folder to make, which must not exist yet. `CODJIVA_STORM_FILES`
/// gives how many files it gets under `src/`, and FILES when it is not
/// set:
///
///   CODJIVA_STORM_DIR=/tmp/storm CODJIVA_STORM_FILES=10000 cargo test
///   --release -p codjiva-core --test many_artifacts storm
#[test]
fn a_storm_folder_is_made() {
    let Some(root) = std::env::var_os("CODJIVA_STORM_DIR") else {
        return;
    };
    let root = Path::new(&root);
    assert!(!root.exists(), "the folder is there already");
    let files = std::env::var("CODJIVA_STORM_FILES")
        .ok()
        .and_then(|text| text.parse::<usize>().ok())
        .unwrap_or(FILES);
    for i in 0..files {
        let path = root.join(rel_of(i));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text_of(i, 0, false)).unwrap();
    }
    let ws = Workspace::open(root).unwrap();
    for i in 0..files {
        record_in(&ws, i, 1, files);
    }
    assert_eq!(artifacts::list(&ws).len(), files);
}

/// Moving a file or a folder gives the new path to the films that name it
/// and changes no other film.
///
/// `CODJIVA_MOVE_FILES` gives how many files the folder has, and FILES
/// when it is not set. With it set, the test also prints how long the two
/// moves took:
///
///   CODJIVA_MOVE_FILES=10000 cargo test --release -p codjiva-core
///   --test many_artifacts moved -- --nocapture
#[test]
fn a_moved_file_changes_only_the_films_that_name_it() {
    let asked = std::env::var("CODJIVA_MOVE_FILES")
        .ok()
        .and_then(|text| text.parse::<usize>().ok());
    let files = asked.unwrap_or(FILES);
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for i in 0..files {
        let path = root.join(rel_of(i));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text_of(i, 0, false)).unwrap();
    }
    let ws = Workspace::open(root).unwrap();
    let ids: Vec<String> =
        (0..files).map(|i| record_in(&ws, i, 1, files)).collect();
    std::fs::create_dir_all(root.join("moved")).unwrap();

    // File 7 is the subject of one film and a source of the four films
    // before it.
    std::fs::rename(root.join(rel_of(7)), root.join("moved/f0007.go")).unwrap();
    let began = Instant::now();
    let one = relocate::relocate(&ws, &rel_of(7), "moved/f0007.go").unwrap();
    let one_took = began.elapsed();
    assert_eq!(one.artifacts, SOURCES_EACH);
    assert_eq!(one.ids.keys().collect::<Vec<_>>(), [&ids[7]]);
    assert!(!artifacts::check(&ws, &one.ids[&ids[7]]).unwrap().stale);
    assert!(!artifacts::check(&ws, &ids[3]).unwrap().stale);

    // The folder d01 holds the files 20 to 39. Their films, and the four
    // films before them, name a file in it.
    std::fs::rename(root.join("src/d01"), root.join("moved/d01")).unwrap();
    let began = Instant::now();
    let folder = relocate::relocate(&ws, "src/d01", "moved/d01").unwrap();
    let folder_took = began.elapsed();
    assert_eq!(folder.artifacts, 20 + SOURCES_EACH - 1);
    assert_eq!(folder.ids.len(), 20);
    assert_eq!(artifacts::list(&ws).len(), files);
    assert!(!artifacts::check(&ws, &folder.ids[&ids[25]]).unwrap().stale);

    if asked.is_some() {
        eprintln!(
            "{files} films: the move of a file took {one_took:?}, the move \
             of a folder of 20 files took {folder_took:?}"
        );
    }
}
