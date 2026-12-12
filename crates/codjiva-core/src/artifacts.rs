//! Artifacts on disk: the visuals and films kept under `.codjiva/artifacts/`.
//!
//!   - `artifacts/<artifactId>/`
//!     - `artifact.json`: what the artifact is and which version is shown.
//!     - `v1/`
//!       - `manifest.json`: everything about this version: sources and their
//!         hashes, agent, checks.
//!       - `model.json`: the agent's analysis of the code.
//!       - `src/`: the sources the agent wrote.
//!       - `index.html`: the page the app built from them.
//!       - `validation.json`: the last self-test report.
//!     - `v2/` ...
//!
//! Versions are only ever added. Regenerating an artifact adds a version; it
//! never replaces one.
//!
//! Whether an artifact is stale is not worked out for every artifact. It is
//! worked out for one artifact when the interface shows it ([`check`]), and
//! when a version of it is recorded or made current. What was found is kept
//! in the artifact's `artifact.json`, and [`list`] gives that for every
//! other artifact. So a change of many source files at once, such as a
//! checkout of another branch, costs nothing until an artifact is opened.
//!
//! The artifacts are read from disk once and are then kept in memory
//! (`Workspace::catalog`). Only this module writes them, and it brings the
//! kept copy of an artifact up to date whenever it writes that artifact.
//!
//! An artifact is about a whole file or folder, or about a part of one file.
//! In the second case its manifests hold that part as a
//! [`Scope`](crate::scope::Scope), and the artifact is a different one from
//! the artifact of the same kind for the whole file.

use crate::error::{AppError, Result};
use crate::scope::{self, Located, Scope};
use crate::util;
use crate::workspace::{hash_bytes, Catalog, Workspace};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactKind {
    Visual,
    Film,
    Pipeline,
    /// A visual that the viewer can run on an input, one step at a time. Its
    /// sources are those of a visual, with a `stepper` in `visual.json` and a
    /// step function in `sim.js`.
    Stepthrough,
    /// The four views. A view is drawn by the runtime from the data in
    /// `view.json`, without a plant. `Schema` shows the data shapes of the
    /// code, `Lanes` who talks to whom in time order, `Structure` a data
    /// structure in memory step by step, and `Map` a folder level by level.
    Schema,
    Lanes,
    Structure,
    Map,
}

impl ArtifactKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ArtifactKind::Visual => "visual",
            ArtifactKind::Film => "film",
            ArtifactKind::Pipeline => "pipeline",
            ArtifactKind::Stepthrough => "stepthrough",
            ArtifactKind::Schema => "schema",
            ArtifactKind::Lanes => "lanes",
            ArtifactKind::Structure => "structure",
            ArtifactKind::Map => "map",
        }
    }

    /// For a view, the name its `view.json` carries in `"view"`, which is
    /// also the kind's own name. `None` for every other kind.
    pub fn view_name(self) -> Option<&'static str> {
        match self {
            ArtifactKind::Schema
            | ArtifactKind::Lanes
            | ArtifactKind::Structure
            | ArtifactKind::Map => Some(self.as_str()),
            _ => None,
        }
    }

    /// The view with the given name, or `None` when there is no such view.
    pub fn view_named(name: &str) -> Option<ArtifactKind> {
        [
            ArtifactKind::Schema,
            ArtifactKind::Lanes,
            ArtifactKind::Structure,
            ArtifactKind::Map,
        ]
        .into_iter()
        .find(|kind| kind.as_str() == name)
    }

    /// The file in a version's `src` folder that declares the artifact:
    /// `film.json` for a film, `view.json` for a view and `visual.json` for
    /// a visual and a step-through. A pipeline has a `visual.json` or a
    /// `film.json`, depending on its form, so this is not asked of one.
    pub fn definition_file(self) -> &'static str {
        match self {
            ArtifactKind::Film => "film.json",
            kind if kind.view_name().is_some() => "view.json",
            _ => "visual.json",
        }
    }
}

/// The contents of `artifact.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactMeta {
    pub schema_version: u32,
    pub id: String,
    pub kind: ArtifactKind,
    pub subject: Vec<String>,
    pub title: String,
    pub created_at: String,
    pub current_version: u32,
    /// What the last check of the artifact found (see [`check`]). `None`
    /// for an artifact that was never checked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked: Option<Checked>,
}

/// What a check of an artifact found: whether its current version still
/// shows the code as it is.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checked {
    /// The version that was checked. What was found says nothing once
    /// another version is the current one.
    pub version: u32,
    /// The source files that had changed, or were gone. Empty for an
    /// artifact that was not stale.
    pub stale_sources: Vec<String>,
    /// For an artifact of a part of a file: where that part was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_now: Option<Located>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Companion {
    pub path: String,
    #[serde(default)]
    pub why: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecord {
    /// The agent's id, such as `claude-code`.
    pub kind: String,
    pub version: Option<String>,
    pub model: Option<String>,
    /// The agent's session, kept so a later fix can continue the same
    /// conversation.
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ValidationRecord {
    /// True when the last self-test found no errors.
    pub passed: bool,
    /// How many times the result was sent back to the agent to be fixed.
    pub iterations: u32,
    pub errors: u32,
    pub warnings: u32,
}

/// Recorded in [`Manifest::sources`] in place of a content hash, for a source
/// file that changed while its version was being made and whose content from
/// before the change is not known. It equals no real hash, so the version
/// counts as stale until it is made again.
pub const CHANGED_DURING_JOB: &str = "changed-during-job";

/// The contents of a version's `manifest.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub schema_version: u32,
    pub artifact_id: String,
    pub version: u32,
    pub kind: ArtifactKind,
    pub title: String,
    pub subject: Vec<String>,
    #[serde(default)]
    pub companions: Vec<Companion>,
    /// The content hash of every source file this version was made from, by
    /// path. An artifact is stale when a file's current hash differs from the
    /// one recorded here. A file that changed while the version was being made
    /// may have [`CHANGED_DURING_JOB`] here in place of a hash.
    pub sources: BTreeMap<String, String>,
    /// The size in bytes of the content that has the hash in `sources`, by
    /// path. A file whose size is different now has changed, which is seen
    /// without reading the file. A path is missing here when its size was
    /// not known, and in versions made before sizes were recorded. Such a
    /// file is judged by its hash alone.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub source_sizes: BTreeMap<String, u64>,
    /// What the user asked this version to show, in their words.
    #[serde(default)]
    pub instructions: String,
    pub agent: AgentRecord,
    pub prompt_version: String,
    pub runtime_version: String,
    /// The length of a film in seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_sec: Option<f64>,
    #[serde(default)]
    pub chapters: Vec<Value>,
    #[serde(default)]
    pub ports: Vec<Value>,
    pub validation: ValidationRecord,
    pub created_at: String,
    /// The version this one was derived from, for a regeneration or a fix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<u32>,
    /// The user's feedback that produced this version, for a fix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    /// What the job cost, where the agent reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    /// For a pipeline: whether it is a `visual` or a `film`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form: Option<String>,
    /// For a pipeline: the artifacts it joins, in flow order, and the joins
    /// between them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<crate::compose::Part>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub joins: Vec<crate::compose::Join>,
    /// For an artifact of a part of a file: that part, as it was when this
    /// version was made. `None` for an artifact of a whole file or folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
}

/// One version, as the interface lists it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionSummary {
    pub version: u32,
    pub created_at: String,
    pub passed: bool,
    pub errors: u32,
    pub warnings: u32,
    pub instructions: String,
    pub agent: String,
    pub model: Option<String>,
    pub parent: Option<u32>,
}

/// One artifact, as the interface lists it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactSummary {
    pub id: String,
    pub kind: ArtifactKind,
    pub title: String,
    pub subject: Vec<String>,
    pub current_version: u32,
    pub versions: Vec<VersionSummary>,
    /// Every source file the current version was made from.
    pub sources: Vec<String>,
    /// True when the last check of the artifact found that a source file
    /// had changed, or was gone, since the current version was made (see
    /// [`check`]). False for an artifact that was never checked.
    pub stale: bool,
    /// The source files that had changed.
    pub stale_sources: Vec<String>,
    pub duration_sec: Option<f64>,
    pub ports: Vec<Value>,
    /// For a pipeline: whether its current version is a `visual` or a `film`,
    /// and its parts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub form: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<crate::compose::Part>,
    /// For an artifact of a part of a file: that part as the current version
    /// recorded it, and where the last check found it. For an artifact that
    /// was never checked, that is where the version recorded it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<Scope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_now: Option<Located>,
}

/// Everything the interface needs to show one version.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactDetail {
    pub manifest: Manifest,
    /// The version's `visual.json` or `film.json`.
    pub definition: Option<Value>,
    pub model: Option<Value>,
    pub validation: Option<Value>,
    /// The size of the built page.
    pub bytes: u64,
}

/// Turns a path into a short name that is safe as a folder name: lower-case
/// letters, digits and underscores, at most 60 characters.
fn slug(path: &str) -> String {
    let mut out = String::new();
    for c in path.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    // A long path keeps its end, which holds the file name.
    let start = trimmed.len().saturating_sub(60);
    trimmed[start..].trim_matches('_').to_string()
}

/// The id of the artifact of `kind` for a set of subject files. The same kind
/// and files always give the same id, in any order, so regenerating adds a
/// version to the same artifact.
pub fn artifact_id(kind: ArtifactKind, subject: &[String]) -> String {
    artifact_id_of(kind, subject, None)
}

/// The id of the artifact of `kind` for a set of subject files, or for the
/// part `scope` of the one subject file.
///
/// Without a scope this is the id [`artifact_id`] gives. With a scope, the
/// scope's id is part of the name and of what is hashed, so every scope of a
/// file has artifacts of its own. The same kind, file and scope id always
/// give the same id.
pub fn artifact_id_of(
    kind: ArtifactKind,
    subject: &[String],
    scope: Option<&Scope>,
) -> String {
    let mut sorted: Vec<&str> = subject.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    let mut hashed = sorted.join("\n");
    let mut name = slug(subject.first().map(String::as_str).unwrap_or(""));
    if let Some(scope) = scope {
        hashed.push_str("\n#");
        hashed.push_str(&scope.id);
        // The file's part of the name is cut so that the id stays within the
        // length `check_id` allows.
        let start = name.len().saturating_sub(40);
        name = format!("{}-{}", name[start..].trim_matches('_'), scope.id);
    }
    let hash = hash_bytes(hashed.as_bytes());
    let short = &hash["sha256:".len().."sha256:".len() + 6];
    format!("{}-{}-{}", kind.as_str(), name, short)
}

/// An id is used as a folder name, so anything that is not one of ours is
/// refused before it reaches the file system.
fn check_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 120
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(AppError::new(
            "bad_artifact_id",
            "That is not a valid artifact id.",
        ))
    }
}

pub fn artifacts_dir(ws: &Workspace) -> PathBuf {
    ws.dot_dir().join("artifacts")
}

pub fn artifact_dir(ws: &Workspace, id: &str) -> Result<PathBuf> {
    check_id(id)?;
    Ok(artifacts_dir(ws).join(id))
}

pub fn version_dir(ws: &Workspace, id: &str, version: u32) -> Result<PathBuf> {
    Ok(artifact_dir(ws, id)?.join(format!("v{version}")))
}

/// The version numbers that exist for an artifact, in order. A version exists
/// once its folder does, whether or not its job has finished.
pub(crate) fn version_numbers(ws: &Workspace, id: &str) -> Result<Vec<u32>> {
    let mut numbers: Vec<u32> = fs::read_dir(artifact_dir(ws, id)?)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .strip_prefix('v')
                .and_then(|n| n.parse().ok())
        })
        .collect();
    numbers.sort_unstable();
    Ok(numbers)
}

/// The number the next version of an artifact gets.
pub fn next_version(ws: &Workspace, id: &str) -> Result<u32> {
    Ok(version_numbers(ws, id)?.last().copied().unwrap_or(0) + 1)
}

pub fn read_manifest(
    ws: &Workspace,
    id: &str,
    version: u32,
) -> Result<Manifest> {
    util::read_json(&version_dir(ws, id, version)?.join("manifest.json"))?
        .ok_or_else(|| {
            AppError::new(
                "not_found",
                "That version of the artifact does not exist.",
            )
        })
}

pub fn read_meta(ws: &Workspace, id: &str) -> Result<ArtifactMeta> {
    util::read_json(&artifact_dir(ws, id)?.join("artifact.json"))?.ok_or_else(
        || AppError::new("not_found", "That artifact does not exist."),
    )
}

/// Records a finished version: writes its manifest and makes it the version
/// that is shown.
pub fn commit_version(ws: &Workspace, manifest: &Manifest) -> Result<()> {
    let id = &manifest.artifact_id;
    util::write_json(
        &version_dir(ws, id, manifest.version)?.join("manifest.json"),
        manifest,
    )?;
    let meta = match read_meta(ws, id) {
        Ok(mut meta) => {
            meta.current_version = manifest.version;
            meta.title = manifest.title.clone();
            meta
        }
        Err(_) => ArtifactMeta {
            schema_version: SCHEMA_VERSION,
            id: id.clone(),
            kind: manifest.kind,
            subject: manifest.subject.clone(),
            title: manifest.title.clone(),
            created_at: manifest.created_at.clone(),
            current_version: manifest.version,
            checked: None,
        },
    };
    util::write_json(&artifact_dir(ws, id)?.join("artifact.json"), &meta)?;
    refresh(ws, id, true);
    write_index(ws)
}

/// The size of each file of `sources` whose content has the hash that is
/// recorded for it there, for [`Manifest::source_sizes`]. A file that has
/// other content now, or that changed while it was being read, is left out.
pub fn sizes_of(
    ws: &Workspace,
    sources: &BTreeMap<String, String>,
) -> BTreeMap<String, u64> {
    sources
        .iter()
        .filter_map(|(path, hash)| match ws.hash_and_size_kept(path)? {
            (now, Some(bytes)) if now == *hash => Some((path.clone(), bytes)),
            _ => None,
        })
        .collect()
}

/// Compares the hashes a manifest recorded with the files as they are now, and
/// returns the paths that differ or no longer exist.
///
/// A file whose recorded size is not its size now is returned without being
/// read. Any other file is read, unless its hash is kept from an earlier
/// call and its size and the time of its last change are the same as then
/// (`Workspace::hash_file_kept`).
///
/// For an artifact of a part of a file, the file of that part is judged by
/// the part alone. `scope_now` says where the part is now. The file is
/// returned when the code of the part has changed or is gone, and is not
/// returned when only other lines of the file have changed.
fn changed_sources(
    ws: &Workspace,
    manifest: &Manifest,
    scope_now: Option<&Located>,
) -> Vec<String> {
    let scoped = manifest.scope.as_ref().zip(scope_now);
    manifest
        .sources
        .iter()
        .filter(|(path, hash)| match scoped {
            Some((scope, now)) if &scope.path == *path => now.state.is_stale(),
            _ => match manifest.source_sizes.get(*path) {
                Some(bytes) if ws.file_size(path) != Some(*bytes) => true,
                _ => ws.hash_file_kept(path).as_ref() != Some(*hash),
            },
        })
        .map(|(path, _)| path.clone())
        .collect()
}

/// What a check of the version `current` finds now.
fn checked_now(ws: &Workspace, current: &Manifest) -> Checked {
    let scope_now = current
        .scope
        .as_ref()
        .map(|scope| scope::locate_kept(ws, scope));
    Checked {
        version: current.version,
        stale_sources: changed_sources(ws, current, scope_now.as_ref()),
        scope_now,
    }
}

/// One artifact as the interface lists it, read from disk.
///   - With `check`, whether the artifact is stale is worked out now. When
///     that differs from what `artifact.json` holds, it is written there.
///   - Without `check`, the summary says what `artifact.json` holds from
///     the last check of the current version. An artifact whose current
///     version was never checked is given as not stale.
fn summarise(ws: &Workspace, id: &str, check: bool) -> Result<ArtifactSummary> {
    let mut meta = read_meta(ws, id)?;
    let mut versions = Vec::new();
    let mut current: Option<Manifest> = None;
    for number in version_numbers(ws, id)? {
        // A version folder without a manifest belongs to a job that is running
        // or was abandoned.
        let Ok(manifest) = read_manifest(ws, id, number) else {
            continue;
        };
        versions.push(VersionSummary {
            version: number,
            created_at: manifest.created_at.clone(),
            passed: manifest.validation.passed,
            errors: manifest.validation.errors,
            warnings: manifest.validation.warnings,
            instructions: manifest.instructions.clone(),
            agent: manifest.agent.kind.clone(),
            model: manifest.agent.model.clone(),
            parent: manifest.parent,
        });
        if number == meta.current_version {
            current = Some(manifest);
        }
    }
    let current = current.ok_or_else(|| {
        AppError::new("not_found", "The artifact has no finished version.")
    })?;
    let found = if check {
        let found = checked_now(ws, &current);
        if meta.checked.as_ref() != Some(&found) {
            meta.checked = Some(found.clone());
            // A folder that cannot be written to still gets its answer.
            let _ = util::write_json(
                &artifact_dir(ws, id)?.join("artifact.json"),
                &meta,
            );
        }
        found
    } else {
        meta.checked
            .take()
            .filter(|kept| kept.version == current.version)
            .unwrap_or_else(|| Checked {
                version: current.version,
                stale_sources: Vec::new(),
                scope_now: current.scope.as_ref().map(|scope| Located {
                    start_line: scope.start_line,
                    end_line: scope.end_line,
                    state: scope::ScopeState::Same,
                }),
            })
    };
    Ok(ArtifactSummary {
        id: meta.id,
        kind: meta.kind,
        title: current.title.clone(),
        subject: current.subject.clone(),
        current_version: meta.current_version,
        versions,
        sources: current.sources.keys().cloned().collect(),
        stale: !found.stale_sources.is_empty(),
        stale_sources: found.stale_sources,
        duration_sec: current.duration_sec,
        ports: current.ports.clone(),
        form: current.form.clone(),
        parts: current.parts.clone(),
        scope: current.scope.clone(),
        scope_now: found.scope_now,
    })
}

/// Every artifact that has at least one finished version, read from disk.
fn read_all(ws: &Workspace) -> Catalog {
    fs::read_dir(artifacts_dir(ws))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| {
            let id = entry.file_name().to_string_lossy().into_owned();
            let summary = summarise(ws, &id, false).ok()?;
            Some((id, summary))
        })
        .collect()
}

/// The artifacts that are kept in memory, sorted by title and then by id.
fn sorted(catalog: &Catalog) -> Vec<ArtifactSummary> {
    let mut found: Vec<ArtifactSummary> = catalog.values().cloned().collect();
    found.sort_by(|a, b| {
        a.title
            .to_lowercase()
            .cmp(&b.title.to_lowercase())
            .then_with(|| a.id.cmp(&b.id))
    });
    found
}

/// Lists every artifact of the workspace that has at least one finished
/// version, by title. Whether each is stale is what its last check found
/// (see [`check`]). No source file is read.
///
/// The first call reads the artifacts from disk, which takes a moment in a
/// folder with thousands of them. Later calls answer from memory.
pub fn list(ws: &Workspace) -> Vec<ArtifactSummary> {
    let mut catalog = ws.catalog.lock().expect("the lock is not poisoned");
    sorted(catalog.get_or_insert_with(|| read_all(ws)))
}

/// Reads the artifact `id` from disk again and brings its kept copy in
/// memory up to date, after this module wrote the artifact. With `check`,
/// whether it is stale is worked out as well. An artifact that no longer
/// exists is taken out. Returns the artifact as it is now.
pub(crate) fn refresh(
    ws: &Workspace,
    id: &str,
    check: bool,
) -> Option<ArtifactSummary> {
    let summary = summarise(ws, id, check).ok();
    let mut catalog = ws.catalog.lock().expect("the lock is not poisoned");
    if let Some(catalog) = catalog.as_mut() {
        match &summary {
            Some(summary) => catalog.insert(id.to_string(), summary.clone()),
            None => catalog.remove(id),
        };
    }
    summary
}

/// Works out whether the artifact `id` is stale now, and returns the
/// artifact with the answer. The interface asks this when it shows the
/// artifact, and again when one of its source files has changed.
///
/// The answer is written to the artifact's `artifact.json` when it differs
/// from the one there, so that [`list`] gives it from then on.
/// `.codjiva/index.json` is written again on a background thread when the
/// artifact became stale or stopped being stale.
pub fn check(ws: &Workspace, id: &str) -> Result<ArtifactSummary> {
    let before = ws
        .catalog
        .lock()
        .expect("the lock is not poisoned")
        .as_ref()
        .and_then(|catalog| catalog.get(id).map(|one| one.stale));
    let Some(summary) = refresh(ws, id, true) else {
        // The reason the artifact cannot be read is the error.
        return summarise(ws, id, true);
    };
    if before != Some(summary.stale) {
        write_index_later(ws);
    }
    Ok(summary)
}

/// The scope of every artifact of a part of the file at `path`, in the order
/// in which [`list`] gives the artifacts: by title, then by id.
///
/// Once [`list`] has read the artifacts, the scopes come from memory. Before
/// that, this reads `artifact.json` of every artifact, and the manifest of
/// the current version of each artifact whose subject is the file. It reads
/// no source file.
pub fn scopes_of_file(ws: &Workspace, path: &str) -> Vec<Scope> {
    if let Some(catalog) = ws
        .catalog
        .lock()
        .expect("the lock is not poisoned")
        .as_ref()
    {
        return sorted(catalog)
            .into_iter()
            .filter_map(|one| one.scope)
            .filter(|scope| scope.path == path)
            .collect();
    }
    let mut found: Vec<(String, String, Scope)> =
        fs::read_dir(artifacts_dir(ws))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.path().is_dir())
            .filter_map(|entry| {
                let id = entry.file_name().to_string_lossy().into_owned();
                let meta = read_meta(ws, &id).ok()?;
                if !meta.subject.iter().any(|file| file == path) {
                    return None;
                }
                let current =
                    read_manifest(ws, &id, meta.current_version).ok()?;
                let scope = current.scope.filter(|s| s.path == path)?;
                Some((current.title.to_lowercase(), meta.id, scope))
            })
            .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    found.into_iter().map(|(_, _, scope)| scope).collect()
}

/// Writes `.codjiva/index.json`, a summary of every artifact for tools that
/// read the folder without the app: which artifacts exist, their current
/// versions, and which artifacts each source file belongs to.
pub fn write_index(ws: &Workspace) -> Result<()> {
    // The artifacts are read from disk if they have not been yet.
    list(ws);
    write_index_of(
        &ws.catalog,
        &ws.index_file,
        &ws.dot_dir().join("index.json"),
    )
}

/// Writes the index file at `path` from the artifacts in `catalog`, while
/// `file` is locked. Nothing is written when the artifacts have not been
/// read from disk.
fn write_index_of(
    catalog: &Mutex<Option<Catalog>>,
    file: &Mutex<()>,
    path: &Path,
) -> Result<()> {
    let _held = file.lock().expect("the lock is not poisoned");
    let artifacts = match &*catalog.lock().expect("the lock is not poisoned") {
        Some(catalog) => sorted(catalog),
        None => return Ok(()),
    };
    let mut by_source: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut entries = serde_json::Map::new();
    for a in &artifacts {
        for source in &a.sources {
            by_source
                .entry(source.clone())
                .or_default()
                .push(a.id.clone());
        }
        entries.insert(
            a.id.clone(),
            serde_json::json!({
                "kind": a.kind,
                "title": a.title,
                "current": a.current_version,
                "sources": a.sources,
                "stale": a.stale,
                "scope": a.scope.as_ref().map(|scope| scope.id.as_str()),
                "ports": a
                    .ports
                    .iter()
                    .filter_map(|p| p.get("id").cloned())
                    .collect::<Vec<_>>(),
            }),
        );
    }
    util::write_json(
        path,
        &serde_json::json!({
            "schemaVersion": SCHEMA_VERSION,
            "artifacts": entries,
            "bySource": by_source
        }),
    )
}

/// Has `.codjiva/index.json` written on a background thread, and returns at
/// once. The file holds every artifact, so writing it takes longer the
/// more artifacts there are. [`check`] uses this, because it runs each
/// time the interface shows an artifact.
///
/// A call while the thread is writing starts no second thread. The thread
/// writes the file once more when it is done, so the file ends with what
/// the last call asked for.
fn write_index_later(ws: &Workspace) {
    {
        let mut write =
            ws.index_write.lock().expect("the lock is not poisoned");
        if write.running {
            write.again = true;
            return;
        }
        write.running = true;
    }
    let catalog = Arc::clone(&ws.catalog);
    let file = Arc::clone(&ws.index_file);
    let state = Arc::clone(&ws.index_write);
    let path = ws.dot_dir().join("index.json");
    std::thread::spawn(move || loop {
        // A folder that cannot be written to is left without the file.
        let _ = write_index_of(&catalog, &file, &path);
        let mut write = state.lock().expect("the lock is not poisoned");
        if !write.again {
            write.running = false;
            break;
        }
        write.again = false;
    });
}

/// Everything about one version. `version` of `None` means the current one.
pub fn detail(
    ws: &Workspace,
    id: &str,
    version: Option<u32>,
) -> Result<ArtifactDetail> {
    let number = match version {
        Some(n) => n,
        None => read_meta(ws, id)?.current_version,
    };
    let dir = version_dir(ws, id, number)?;
    let manifest = read_manifest(ws, id, number)?;
    let read = |name: &str| -> Option<Value> {
        util::read_json(&dir.join(name)).ok().flatten()
    };
    // A pipeline in film form has a film.json too, which is tried first for
    // every kind that is not a view.
    let definition = if manifest.kind == ArtifactKind::Film {
        read("src/film.json")
    } else if manifest.kind.view_name().is_some() {
        read("src/view.json")
    } else {
        read("src/visual.json")
    };
    Ok(ArtifactDetail {
        definition,
        model: read("model.json"),
        validation: read("validation.json"),
        bytes: fs::metadata(dir.join("index.html"))
            .map(|m| m.len())
            .unwrap_or(0),
        manifest,
    })
}

/// The built page of a version, for the frame that shows it.
pub fn read_page(ws: &Workspace, id: &str, version: u32) -> Result<String> {
    fs::read_to_string(version_dir(ws, id, version)?.join("index.html"))
        .map_err(|e| AppError::io("read the artifact", e))
}

/// Makes an existing version the one that is shown.
pub fn set_current(ws: &Workspace, id: &str, version: u32) -> Result<()> {
    read_manifest(ws, id, version)?;
    let mut meta = read_meta(ws, id)?;
    meta.current_version = version;
    util::write_json(&artifact_dir(ws, id)?.join("artifact.json"), &meta)?;
    refresh(ws, id, true);
    write_index(ws)
}

/// Deletes an artifact and all its versions.
pub fn delete(ws: &Workspace, id: &str) -> Result<()> {
    let dir = artifact_dir(ws, id)?;
    if dir.is_dir() {
        fs::remove_dir_all(&dir)
            .map_err(|e| AppError::io("delete the artifact", e))?;
    }
    refresh(ws, id, false);
    write_index(ws)
}

/// Copies a version's self-contained page to `dest`, a path the user chose.
pub fn export(
    ws: &Workspace,
    id: &str,
    version: Option<u32>,
    dest: &std::path::Path,
) -> Result<()> {
    let number = match version {
        Some(n) => n,
        None => read_meta(ws, id)?.current_version,
    };
    fs::copy(version_dir(ws, id, number)?.join("index.html"), dest)
        .map(|_| ())
        .map_err(|e| AppError::io("export the artifact", e))
}

/// The artifacts as [`list`] gives them after every one of them was
/// checked, for tests that change source files and then read which
/// artifacts are stale.
#[cfg(test)]
pub(crate) fn list_checked(ws: &Workspace) -> Vec<ArtifactSummary> {
    for one in list(ws) {
        check(ws, &one.id).expect("the artifact can be checked");
    }
    list(ws)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::write(dir.path().join("src/handler.go"), "package a\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        (dir, ws)
    }

    fn manifest(ws: &Workspace, id: &str, version: u32) -> Manifest {
        Manifest {
            schema_version: SCHEMA_VERSION,
            artifact_id: id.into(),
            version,
            kind: ArtifactKind::Visual,
            title: format!("Handler v{version}"),
            subject: vec!["src/handler.go".into()],
            companions: vec![],
            sources: BTreeMap::from([(
                "src/handler.go".to_string(),
                ws.hash_file("src/handler.go").unwrap(),
            )]),
            source_sizes: BTreeMap::new(),
            instructions: "show limits".into(),
            agent: AgentRecord {
                kind: "claude-code".into(),
                ..AgentRecord::default()
            },
            prompt_version: "1.0.0".into(),
            runtime_version: "1.0.0".into(),
            duration_sec: None,
            chapters: vec![],
            ports: vec![],
            validation: ValidationRecord {
                passed: true,
                iterations: 1,
                errors: 0,
                warnings: 2,
            },
            created_at: "2026-11-14T12:00:00Z".into(),
            parent: None,
            feedback: None,
            cost_usd: Some(0.4),
            form: None,
            parts: vec![],
            joins: vec![],
            scope: None,
        }
    }

    #[test]
    fn ids_are_stable_readable_and_independent_of_order() {
        let a = artifact_id(
            ArtifactKind::Film,
            &[
                "internal/orders/handler.go".into(),
                "internal/orders/store.go".into(),
            ],
        );
        assert!(a.starts_with("film-internal_orders_handler_go-"), "{a}");
        assert_eq!(a.len(), "film-internal_orders_handler_go-".len() + 6);
        let same_set = artifact_id(
            ArtifactKind::Film,
            &[
                "internal/orders/handler.go".into(),
                "internal/orders/store.go".into(),
            ],
        );
        assert_eq!(a, same_set);
        assert_ne!(
            a,
            artifact_id(
                ArtifactKind::Visual,
                &[
                    "internal/orders/handler.go".into(),
                    "internal/orders/store.go".into()
                ]
            )
        );
        assert_ne!(
            a,
            artifact_id(
                ArtifactKind::Film,
                &["internal/orders/handler.go".into()]
            )
        );
        let long = artifact_id(
            ArtifactKind::Visual,
            &[format!("{}/file.rs", "deep/".repeat(40))],
        );
        assert!(
            long.len() <= 7 + 60 + 7 && long.contains("file_rs"),
            "{long}"
        );
    }

    #[test]
    fn folder_names_that_are_not_ids_are_refused() {
        let (_dir, ws) = workspace();
        for bad in ["../x", "a/b", "", "a b"] {
            assert_eq!(
                artifact_dir(&ws, bad).unwrap_err().code,
                "bad_artifact_id",
                "{bad:?}"
            );
        }
    }

    #[test]
    fn versions_are_added_listed_and_switched() {
        let (dir, ws) = workspace();
        let id = artifact_id(ArtifactKind::Visual, &["src/handler.go".into()]);
        assert_eq!(next_version(&ws, &id).unwrap(), 1);
        for v in [1, 2] {
            fs::create_dir_all(version_dir(&ws, &id, v).unwrap().join("src"))
                .unwrap();
            fs::write(
                version_dir(&ws, &id, v).unwrap().join("index.html"),
                format!("<html>{v}</html>"),
            )
            .unwrap();
            commit_version(&ws, &manifest(&ws, &id, v)).unwrap();
        }
        // A version folder whose job never finished is not a version.
        fs::create_dir_all(version_dir(&ws, &id, 3).unwrap()).unwrap();
        assert_eq!(next_version(&ws, &id).unwrap(), 4);

        let listed = list(&ws);
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (
                listed[0].current_version,
                listed[0].versions.len(),
                listed[0].title.as_str(),
                listed[0].stale
            ),
            (2, 2, "Handler v2", false)
        );

        set_current(&ws, &id, 1).unwrap();
        assert_eq!(list(&ws)[0].current_version, 1);
        assert_eq!(read_page(&ws, &id, 1).unwrap(), "<html>1</html>");
        assert_eq!(set_current(&ws, &id, 9).unwrap_err().code, "not_found");

        let index: Value = serde_json::from_str(
            &fs::read_to_string(dir.path().join(".codjiva/index.json"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(index["bySource"]["src/handler.go"][0], id);

        let out = dir.path().join("exported.html");
        export(&ws, &id, None, &out).unwrap();
        assert_eq!(fs::read_to_string(out).unwrap(), "<html>1</html>");

        delete(&ws, &id).unwrap();
        assert!(list(&ws).is_empty());
    }

    #[test]
    fn an_artifact_of_a_part_of_a_file_is_its_own_and_goes_stale_with_that_part(
    ) {
        const CODE: &str =
            "package a\n\nfunc Read() int {\n\treturn 1\n}\n\nfunc \
                            Write() {\n}\n";
        let (dir, ws) = workspace();
        fs::write(dir.path().join("src/handler.go"), CODE).unwrap();
        let subject = vec!["src/handler.go".to_string()];
        let scope = scope::for_selection(&ws, "src/handler.go", 3, 5, &[])
            .unwrap()
            .symbol
            .unwrap();
        let id = artifact_id_of(ArtifactKind::Visual, &subject, Some(&scope));
        assert!(id.starts_with("visual-src_handler_go-read-"), "{id}");
        assert_ne!(id, artifact_id(ArtifactKind::Visual, &subject));
        assert!(artifact_dir(&ws, &id).is_ok());
        // A long path and a long scope id still give a valid folder name.
        let long = Scope {
            id: "x".repeat(40),
            ..scope.clone()
        };
        let deep = vec![format!("{}/file.rs", "deep/".repeat(40))];
        let long_id =
            artifact_id_of(ArtifactKind::Stepthrough, &deep, Some(&long));
        assert!(artifact_dir(&ws, &long_id).is_ok(), "{long_id}");

        fs::create_dir_all(version_dir(&ws, &id, 1).unwrap()).unwrap();
        let mut made = manifest(&ws, &id, 1);
        made.scope = Some(scope);
        commit_version(&ws, &made).unwrap();
        let listed = &list_checked(&ws)[0];
        assert!(!listed.stale);
        assert_eq!(listed.scope.as_ref().unwrap().id, "read");

        // Another function of the file changes. The file's hash is different,
        // and the part is not, so the artifact is not stale.
        fs::write(
            dir.path().join("src/handler.go"),
            CODE.replace("Write() {\n", "Write() {\n\t// more\n"),
        )
        .unwrap();
        assert!(!list_checked(&ws)[0].stale);

        // The part itself changes.
        fs::write(
            dir.path().join("src/handler.go"),
            CODE.replace("return 1", "return 2"),
        )
        .unwrap();
        let after = &list_checked(&ws)[0];
        assert!(after.stale);
        assert_eq!(after.stale_sources, vec!["src/handler.go"]);
        assert_eq!(after.scope_now.unwrap().state, scope::ScopeState::Changed);
    }

    /// Records version 1 of a visual of `file`, made from `sources`, with
    /// the sizes of the sources when `sized` is true. Returns its id.
    fn visual_of(
        ws: &Workspace,
        file: &str,
        sources: &[&str],
        sized: bool,
    ) -> String {
        let id = artifact_id(ArtifactKind::Visual, &[file.to_string()]);
        fs::create_dir_all(version_dir(ws, &id, 1).unwrap()).unwrap();
        let mut made = manifest(ws, &id, 1);
        made.subject = vec![file.to_string()];
        made.sources = sources
            .iter()
            .map(|f| (f.to_string(), ws.hash_file(f).unwrap()))
            .collect();
        if sized {
            made.source_sizes = sizes_of(ws, &made.sources);
            assert_eq!(made.source_sizes.len(), sources.len());
        }
        commit_version(ws, &made).unwrap();
        id
    }

    #[test]
    fn listing_reads_no_source_file_and_a_check_reads_only_what_changed() {
        let (dir, ws) = workspace();
        fs::write(dir.path().join("src/store.go"), "package a\n").unwrap();
        let both = ["src/handler.go", "src/store.go"];
        let first = visual_of(&ws, "src/handler.go", &both, false);
        let second = visual_of(&ws, "src/store.go", &both, false);
        // Each of the two source files was read once, when the first
        // version was recorded.
        assert_eq!(ws.files_hashed(), 2);

        // A source file changes. The list still says what the last check
        // found, and reads no file.
        fs::write(dir.path().join("src/store.go"), "package a\n// more\n")
            .unwrap();
        assert!(list(&ws).iter().all(|one| !one.stale));
        assert_eq!(ws.files_hashed(), 2);

        // A check of one artifact reads the changed file, and the list
        // then says that this artifact is stale and nothing about the
        // other one.
        let checked = check(&ws, &first).unwrap();
        assert_eq!(checked.stale_sources, vec!["src/store.go"]);
        assert_eq!(ws.files_hashed(), 3);
        let stale: Vec<String> = list(&ws)
            .into_iter()
            .filter(|one| one.stale)
            .map(|one| one.id)
            .collect();
        assert_eq!(stale, vec![first.clone()]);
        // The second artifact has the same sources, and its check reads
        // no file again.
        assert!(check(&ws, &second).unwrap().stale);
        assert_eq!(ws.files_hashed(), 3);

        // What a check found is kept on disk: a workspace that is opened
        // anew lists it without reading a source file.
        let again = Workspace::open(dir.path()).unwrap();
        assert!(list(&again).iter().all(|one| one.stale));
        assert_eq!(again.files_hashed(), 0);
        // The index file is written on a background thread after a check
        // found another answer, so the test waits for it.
        let began = std::time::Instant::now();
        loop {
            let index: Value =
                fs::read_to_string(dir.path().join(".codjiva/index.json"))
                    .ok()
                    .and_then(|text| serde_json::from_str(&text).ok())
                    .unwrap_or_default();
            if index["artifacts"][&first]["stale"] == true {
                break;
            }
            assert!(began.elapsed().as_secs() < 10, "{index}");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }

        // The file goes back to what the artifacts were made from, and a
        // check finds the artifact current again.
        fs::write(dir.path().join("src/store.go"), "package a\n").unwrap();
        assert!(!check(&again, &first).unwrap().stale);
        assert!(check(&again, "visual-none-000000").is_err());
    }

    #[test]
    fn a_source_with_another_size_is_stale_without_being_read() {
        let (dir, ws) = workspace();
        let id = visual_of(&ws, "src/handler.go", &["src/handler.go"], true);
        let read = ws.files_hashed();
        assert!(!check(&ws, &id).unwrap().stale);

        // The file gets another length, as a log does that is added to.
        fs::write(dir.path().join("src/handler.go"), "package a\n// more\n")
            .unwrap();
        assert!(check(&ws, &id).unwrap().stale);
        fs::write(dir.path().join("src/handler.go"), "package a\n// most\n\n")
            .unwrap();
        assert!(check(&ws, &id).unwrap().stale);
        fs::remove_file(dir.path().join("src/handler.go")).unwrap();
        assert!(check(&ws, &id).unwrap().stale);
        assert_eq!(ws.files_hashed(), read, "no file was read");

        // Other content of the recorded length is found by its hash.
        fs::write(dir.path().join("src/handler.go"), "package b\n").unwrap();
        assert!(check(&ws, &id).unwrap().stale);
        assert_eq!(ws.files_hashed(), read + 1);
    }

    #[test]
    fn the_scopes_of_a_file_are_read_without_its_source_files() {
        const CODE: &str = "package a\n\nfunc Read() int {\n\treturn 1\n}\n";
        let (dir, ws) = workspace();
        fs::write(dir.path().join("src/handler.go"), CODE).unwrap();
        fs::write(dir.path().join("src/store.go"), CODE).unwrap();
        let mut scopes = Vec::new();
        for (file, title) in
            [("src/handler.go", "Zebra"), ("src/store.go", "Apple")]
        {
            let subject = vec![file.to_string()];
            let scope = scope::for_selection(&ws, file, 3, 5, &[])
                .unwrap()
                .symbol
                .unwrap();
            let id =
                artifact_id_of(ArtifactKind::Visual, &subject, Some(&scope));
            fs::create_dir_all(version_dir(&ws, &id, 1).unwrap()).unwrap();
            let mut made = manifest(&ws, &id, 1);
            made.title = title.into();
            made.subject = subject;
            made.scope = Some(scope.clone());
            commit_version(&ws, &made).unwrap();
            scopes.push(scope);
        }
        // An artifact of the whole file has no scope.
        let whole = artifact_id(ArtifactKind::Film, &["src/handler.go".into()]);
        fs::create_dir_all(version_dir(&ws, &whole, 1).unwrap()).unwrap();
        commit_version(&ws, &manifest(&ws, &whole, 1)).unwrap();

        let read = ws.files_hashed();
        assert_eq!(
            scopes_of_file(&ws, "src/handler.go"),
            vec![scopes[0].clone()]
        );
        assert_eq!(
            scopes_of_file(&ws, "src/store.go"),
            vec![scopes[1].clone()]
        );
        assert!(scopes_of_file(&ws, "src/other.go").is_empty());
        assert_eq!(ws.files_hashed(), read);
        // The source files are gone and the scopes are still found.
        fs::remove_file(dir.path().join("src/handler.go")).unwrap();
        assert_eq!(scopes_of_file(&ws, "src/handler.go").len(), 1);
    }

    #[test]
    fn an_artifact_is_stale_when_a_source_changes_or_disappears() {
        let (dir, ws) = workspace();
        let id = artifact_id(ArtifactKind::Visual, &["src/handler.go".into()]);
        fs::create_dir_all(version_dir(&ws, &id, 1).unwrap()).unwrap();
        commit_version(&ws, &manifest(&ws, &id, 1)).unwrap();
        assert!(!list_checked(&ws)[0].stale);
        fs::write(dir.path().join("src/handler.go"), "package a\n// changed\n")
            .unwrap();
        let after = &list_checked(&ws)[0];
        assert!(after.stale);
        assert_eq!(after.stale_sources, vec!["src/handler.go"]);
        fs::write(dir.path().join("src/handler.go"), "package a\n").unwrap();
        assert!(
            !list_checked(&ws)[0].stale,
            "restoring the file's content clears the stale mark"
        );
        fs::remove_file(dir.path().join("src/handler.go")).unwrap();
        assert!(list_checked(&ws)[0].stale);
    }
}
