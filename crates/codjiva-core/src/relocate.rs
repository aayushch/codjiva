//! Making the artifacts and the discussions of a file or folder follow it
//! to another path.
//!
//! An artifact and a discussion record the path of the file they are about.
//! When that file has another path, because it was moved or renamed, they
//! would still name the old path, and the interface finds the artifacts of
//! a file by its path. [`relocate`] writes the new path wherever the old
//! one is recorded:
//!
//!   - In `artifact.json`: the subject and the sources that were found
//!     changed at the last check.
//!   - In the `manifest.json` of every version: the subject, the sources
//!     with their hashes and sizes, the companions, and the file of the
//!     part for an artifact of a part of a file.
//!   - In the JSON files the agent wrote for every version, under `src/`
//!     and in `model.json`: every member named `path`. Those are the places
//!     in the code that the parts of a visual and the bubbles of a film
//!     refer to, which the interface opens in the source view.
//!   - In every discussion: its file, the file of its part, and the places
//!     in the code that its answers name.
//!
//! The built page `index.html` is not changed. It refers to code by the id
//! of a part of the visual, and the interface looks the path up in the
//! files above.
//!
//! The id of an artifact is made from its kind and the paths of its subject
//! (`artifacts::artifact_id_of`), and a job finds the artifact it adds a
//! version to by that id. So an artifact whose subject has another path
//! gets the id of the new path: its folder is renamed, and the new id is
//! written wherever the old one is recorded. Those places are its own
//! `artifact.json` and manifests, the parts and joins of every pipeline
//! that uses it, the `pipeline.json` of such a pipeline, and the
//! discussions about it and the notes on it. A pipeline's subject is made
//! of the subjects of its parts, so a pipeline of such an artifact gets a
//! new id too.
//!
//! Only the artifacts whose current version names the old path are
//! changed, so that the work does not grow with the number of artifacts
//! that have nothing to do with the file. Every version of such an artifact
//! is changed. Every discussion file is read, as it is for the list of
//! discussions.

use crate::artifacts::{
    self, ArtifactKind, ArtifactMeta, ArtifactSummary, Manifest,
};
use crate::error::{AppError, Result};
use crate::threads;
use crate::util;
use crate::workspace::Workspace;
use regex::Regex;
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

/// What [`relocate`] did.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relocated {
    /// How many artifacts name the new path now.
    pub artifacts: usize,
    /// How many discussions name the new path now.
    pub threads: usize,
    /// For every artifact that has another id now: the id it had, and the
    /// id it has now.
    pub ids: BTreeMap<String, String>,
    /// The titles of the artifacts that still name the old path, because
    /// the new path already has an artifact of the same kind.
    pub kept: Vec<String>,
}

/// A file or folder that has another path now: the path it had and the
/// path it has, both without a slash at the end.
struct Move<'a> {
    from: &'a str,
    to: &'a str,
}

impl Move<'_> {
    /// The path that `path` has now, or `None` for a path that is the same
    /// as before.
    ///   - The path `from` itself is `to` now.
    ///   - `from` with a slash at its end, which is how the subject of an
    ///     artifact of a folder is written, is `to` with a slash at its end.
    ///   - A path inside the folder `from` is the same path inside `to`.
    fn of(&self, path: &str) -> Option<String> {
        if path == self.from {
            return Some(self.to.to_string());
        }
        let inside = path.strip_prefix(self.from)?.strip_prefix('/')?;
        Some(format!("{}/{inside}", self.to))
    }

    fn names(&self, path: &str) -> bool {
        self.of(path).is_some()
    }

    /// Writes the path that `path` has now into it. Returns whether that
    /// is another path than before.
    fn apply(&self, path: &mut String) -> bool {
        match self.of(path) {
            Some(now) => {
                *path = now;
                true
            }
            None => false,
        }
    }

    fn applied(&self, path: String) -> String {
        self.of(&path).unwrap_or(path)
    }
}

/// Writes the id that the artifact `id` has now into it, when `ids` has
/// one for it. Returns whether it did.
fn rename_id(id: &mut String, ids: &BTreeMap<String, String>) -> bool {
    match ids.get(id.as_str()) {
        Some(now) => {
            *id = now.clone();
            true
        }
        None => false,
    }
}

/// Finds, in the text of a JSON file, the members with one name whose
/// value is a string.
struct Members {
    name: &'static str,
    pattern: Regex,
}

impl Members {
    fn named(name: &'static str) -> Members {
        // The name in quotes, a colon, and a string in quotes in which a
        // backslash takes the character after it with it.
        let pattern =
            format!(r#""{}"(\s*:\s*)("(?:[^"\\]|\\.)*")"#, regex::escape(name));
        Members {
            name,
            pattern: Regex::new(&pattern).expect("the pattern is valid"),
        }
    }

    /// `text` with the value of each of these members replaced by what
    /// `change` gives for it, or `None` when `change` gives nothing for any
    /// of them. Everything else in the text stays as it is, byte for byte,
    /// so a file the agent laid out by hand keeps its layout.
    fn replaced(
        &self,
        text: &str,
        change: &dyn Fn(&str) -> Option<String>,
    ) -> Option<String> {
        let mut changed = false;
        let out = self.pattern.replace_all(text, |found: &regex::Captures| {
            let value: Option<String> = serde_json::from_str(&found[2]).ok();
            match value.as_deref().and_then(change) {
                Some(now) => {
                    changed = true;
                    let quoted = serde_json::Value::String(now).to_string();
                    format!("\"{}\"{}{quoted}", self.name, &found[1])
                }
                None => found[0].to_string(),
            }
        });
        changed.then(|| out.into_owned())
    }
}

/// Everything [`relocate`] needs to change one file: the move, the ids
/// that changed so far, and the two kinds of members to look for in the
/// files the agent wrote.
struct Change<'a> {
    moved: &'a Move<'a>,
    ids: &'a BTreeMap<String, String>,
    paths: &'a Members,
    artifact_ids: &'a Members,
}

impl Change<'_> {
    /// Writes the new path and the new ids into the JSON file at `file`,
    /// which the agent wrote. A file that is not there, cannot be read or
    /// names neither is left as it is.
    fn patch_file(&self, file: &Path) -> Result<()> {
        let Ok(text) = fs::read_to_string(file) else {
            return Ok(());
        };
        let with_paths =
            self.paths.replaced(&text, &|path| self.moved.of(path));
        let so_far = with_paths.as_deref().unwrap_or(&text);
        let with_ids = self
            .artifact_ids
            .replaced(so_far, &|id| self.ids.get(id).cloned());
        match with_ids.or(with_paths) {
            Some(now) => util::write_atomic(file, &now),
            None => Ok(()),
        }
    }

    /// Does what `patch_file` does for every JSON file in the folder `dir`
    /// and in the folders inside it.
    fn patch_folder(&self, dir: &Path) -> Result<()> {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                self.patch_folder(&path)?;
            } else if path.extension().is_some_and(|e| e == "json") {
                self.patch_file(&path)?;
            }
        }
        Ok(())
    }

    fn manifest(&self, manifest: &mut Manifest, id: &str) {
        let moved = self.moved;
        manifest.artifact_id = id.to_string();
        for path in &mut manifest.subject {
            moved.apply(path);
        }
        for companion in &mut manifest.companions {
            moved.apply(&mut companion.path);
        }
        manifest.sources = std::mem::take(&mut manifest.sources)
            .into_iter()
            .map(|(path, hash)| (moved.applied(path), hash))
            .collect();
        manifest.source_sizes = std::mem::take(&mut manifest.source_sizes)
            .into_iter()
            .map(|(path, bytes)| (moved.applied(path), bytes))
            .collect();
        if let Some(scope) = manifest.scope.as_mut() {
            moved.apply(&mut scope.path);
        }
        for part in &mut manifest.parts {
            rename_id(&mut part.artifact, self.ids);
        }
        for join in &mut manifest.joins {
            rename_id(&mut join.from_artifact, self.ids);
            rename_id(&mut join.to_artifact, self.ids);
        }
    }

    /// Writes the new path and the new ids into every file of the artifact
    /// `id`, and renames its folder to `new_id` when that is another id.
    fn artifact(&self, ws: &Workspace, id: &str, new_id: &str) -> Result<()> {
        let dir = artifacts::artifact_dir(ws, id)?;
        for number in artifacts::version_numbers(ws, id)? {
            let version = dir.join(format!("v{number}"));
            let file = version.join("manifest.json");
            // A version folder without a manifest that can be read belongs
            // to a job that is running or was abandoned.
            let Ok(Some(mut manifest)) = util::read_json::<Manifest>(&file)
            else {
                continue;
            };
            self.manifest(&mut manifest, new_id);
            util::write_json(&file, &manifest)?;
            self.patch_folder(&version.join("src"))?;
            self.patch_file(&version.join("model.json"))?;
        }
        let mut meta: ArtifactMeta = artifacts::read_meta(ws, id)?;
        meta.id = new_id.to_string();
        for path in &mut meta.subject {
            self.moved.apply(path);
        }
        if let Some(checked) = meta.checked.as_mut() {
            for path in &mut checked.stale_sources {
                self.moved.apply(path);
            }
        }
        util::write_json(&dir.join("artifact.json"), &meta)?;
        if new_id != id {
            fs::rename(&dir, artifacts::artifact_dir(ws, new_id)?)
                .map_err(|e| AppError::io("rename the artifact", e))?;
        }
        Ok(())
    }

    /// Writes the new path and the new ids into every discussion that
    /// names the old ones. Returns how many discussions that were.
    ///
    /// The file of a discussion about a change is not touched: it is the
    /// path the file had in that change.
    fn threads(&self, ws: &Workspace) -> Result<usize> {
        let moved = self.moved;
        let mut count = 0;
        for mut thread in threads::stored(ws) {
            let mut changed = moved.apply(&mut thread.path);
            if let Some(scope) = thread.scope.as_mut() {
                changed |= moved.apply(&mut scope.path);
            }
            if let Some(id) = thread.artifact_id.as_mut() {
                changed |= rename_id(id, self.ids);
            }
            for message in &mut thread.messages {
                let about = message.about.as_mut();
                if let Some(id) = about.and_then(|a| a.artifact_id.as_mut()) {
                    changed |= rename_id(id, self.ids);
                }
                for place in &mut message.refs {
                    changed |= moved.apply(&mut place.path);
                }
                for note in &mut message.notes {
                    changed |= rename_id(&mut note.artifact_id, self.ids);
                }
            }
            if changed {
                threads::save(ws, &thread)?;
                count += 1;
            }
        }
        Ok(count)
    }
}

/// The id the artifact `one` has once its subject has the new paths. That
/// is the id it has already when no path of its subject changes, which is
/// the case for an artifact that only has the moved file as a companion.
fn id_after(one: &ArtifactSummary, moved: &Move) -> String {
    if !one.subject.iter().any(|path| moved.names(path)) {
        return one.id.clone();
    }
    let subject: Vec<String> = one
        .subject
        .iter()
        .map(|path| moved.applied(path.clone()))
        .collect();
    artifacts::artifact_id_of(one.kind, &subject, one.scope.as_ref())
}

/// Makes the artifacts and the discussions that name the file or folder
/// `from` name `to` instead, after it was moved or renamed to there (see
/// the top of this file). Both are paths inside the workspace. A slash at
/// the end of either is ignored. Nothing is checked on disk: neither path
/// has to exist.
///
/// An artifact stays as it is when the new path already has an artifact of
/// the same kind, which is the case when one was made of the file after it
/// had moved. Its title is returned in [`Relocated::kept`].
pub fn relocate(ws: &Workspace, from: &str, to: &str) -> Result<Relocated> {
    let moved = Move {
        from: from.trim_end_matches('/'),
        to: to.trim_end_matches('/'),
    };
    let mut done = Relocated::default();
    if moved.from.is_empty() || moved.to.is_empty() || moved.from == moved.to {
        return Ok(done);
    }
    let paths = Members::named("path");
    let artifact_ids = Members::named("artifact");
    let all = artifacts::list(ws);
    let names_the_file = |one: &ArtifactSummary| {
        one.subject.iter().any(|path| moved.names(path))
            || one.sources.iter().any(|path| moved.names(path))
            || one.scope.as_ref().is_some_and(|s| moved.names(&s.path))
    };
    // The artifacts that are not pipelines come first, so that the ids
    // they get are known when the pipelines that use them are changed.
    let is_pipeline =
        |one: &&ArtifactSummary| one.kind == ArtifactKind::Pipeline;
    let plain = all.iter().filter(|one| !is_pipeline(one));
    let pipelines = all.iter().filter(is_pipeline);
    for one in plain.chain(pipelines) {
        let uses_renamed = one
            .parts
            .iter()
            .any(|part| done.ids.contains_key(&part.artifact));
        if !names_the_file(one) && !uses_renamed {
            continue;
        }
        let new_id = id_after(one, &moved);
        let taken =
            new_id != one.id && artifacts::artifact_dir(ws, &new_id)?.exists();
        if taken {
            done.kept.push(one.title.clone());
            continue;
        }
        let change = Change {
            moved: &moved,
            ids: &done.ids,
            paths: &paths,
            artifact_ids: &artifact_ids,
        };
        change.artifact(ws, &one.id, &new_id)?;
        // The kept copy of the artifact under the id it had is dropped,
        // and the artifact is read again under the id it has.
        if new_id != one.id {
            artifacts::refresh(ws, &one.id, false);
        }
        artifacts::refresh(ws, &new_id, true);
        if new_id != one.id {
            done.ids.insert(one.id.clone(), new_id);
        }
        done.artifacts += 1;
    }
    let change = Change {
        moved: &moved,
        ids: &done.ids,
        paths: &paths,
        artifact_ids: &artifact_ids,
    };
    done.threads = change.threads(ws)?;
    if done.artifacts > 0 {
        artifacts::write_index(ws)?;
    }
    Ok(done)
}

/// Does what [`relocate`] does for a file or folder that was moved or
/// renamed outside the app, after the user said where it is now. `from` is
/// the path the artifacts name, with a slash at its end for a folder, and
/// `to` is the path the user chose.
///
/// It fails without changing anything in three cases.
///   - `from` is still there, with the code `still_there`.
///   - Nothing is at `to`, with the code `not_found`.
///   - `from` is a folder and `to` is a file, or the other way round, with
///     the code `wrong_kind`.
pub fn locate(ws: &Workspace, from: &str, to: &str) -> Result<Relocated> {
    let was_folder = from.ends_with('/');
    let from = from.trim_end_matches('/');
    let to = to.trim_end_matches('/');
    let old = ws.resolve(from)?;
    if fs::symlink_metadata(&old).is_ok() {
        return Err(AppError::new(
            "still_there",
            format!("{from} is still there."),
        ));
    }
    let Ok(facts) = fs::metadata(ws.resolve(to)?) else {
        return Err(AppError::new("not_found", format!("There is no {to}.")));
    };
    if facts.is_dir() != was_folder {
        let wanted = if was_folder { "folder" } else { "file" };
        return Err(AppError::new(
            "wrong_kind",
            format!("{from} was a {wanted}. Choose a {wanted}."),
        ));
    }
    relocate(ws, from, to)
}

/// The files that the file `path`, which artifacts name and which is gone,
/// may be now: every file of the workspace that has the same file name and
/// the same content that `path` had when an artifact was last made of it.
/// Empty for a folder, and for a file that no artifact was made of.
///
/// A file whose size differs from the recorded one is left out without
/// being read.
pub fn candidates(ws: &Workspace, path: &str) -> Vec<String> {
    if path.ends_with('/') {
        return Vec::new();
    }
    let recorded = artifacts::list(ws)
        .into_iter()
        .filter(|one| one.sources.iter().any(|source| source == path))
        .find_map(|one| {
            let manifest =
                artifacts::read_manifest(ws, &one.id, one.current_version)
                    .ok()?;
            let hash = manifest.sources.get(path)?.clone();
            Some((hash, manifest.source_sizes.get(path).copied()))
        });
    let Some((hash, size)) = recorded else {
        return Vec::new();
    };
    let name = path.rsplit('/').next().unwrap_or(path).to_string();
    ws.files_named(&[name])
        .into_iter()
        .filter(|found| found != path)
        .filter(|found| match size {
            Some(bytes) => ws.file_size(found) == Some(bytes),
            None => true,
        })
        .filter(|found| ws.hash_file_kept(found).as_ref() == Some(&hash))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HANDLER: &str = "src/handler.go";
    const STORE: &str = "src/store.go";

    fn workspace() -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("src")).unwrap();
        fs::create_dir_all(dir.path().join("lib")).unwrap();
        fs::write(dir.path().join(HANDLER), "package a\n// handler\n").unwrap();
        fs::write(dir.path().join(STORE), "package a\n// store\n").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        (dir, ws)
    }

    /// Records version 1 of an artifact of `kind` whose subject is
    /// `subject` and whose sources are `sources`, as they are on disk.
    /// `more` is merged into the manifest. Returns the artifact's id.
    fn artifact(
        ws: &Workspace,
        kind: &str,
        subject: &[&str],
        sources: &[&str],
        more: serde_json::Value,
    ) -> String {
        let subject: Vec<String> =
            subject.iter().map(|path| path.to_string()).collect();
        let hashes: BTreeMap<&str, String> = sources
            .iter()
            .map(|path| (*path, ws.hash_file(path).unwrap()))
            .collect();
        let sizes: BTreeMap<&str, u64> = sources
            .iter()
            .map(|path| (*path, ws.file_size(path).unwrap()))
            .collect();
        let mut manifest = json!({
            "schemaVersion": 1, "artifactId": "", "version": 1,
            "kind": kind, "title": format!("{kind} of {}", subject[0]),
            "subject": subject, "sources": hashes, "sourceSizes": sizes,
            "agent": { "kind": "scripted" },
            "promptVersion": "1.0.0", "runtimeVersion": "1.0.0",
            "validation": {
                "passed": true, "iterations": 0, "errors": 0, "warnings": 0
            },
            "createdAt": "2026-12-01T10:00:00Z",
        });
        for (name, value) in more.as_object().unwrap() {
            manifest[name] = value.clone();
        }
        let mut manifest: Manifest = serde_json::from_value(manifest).unwrap();
        manifest.artifact_id = artifacts::artifact_id_of(
            manifest.kind,
            &manifest.subject,
            manifest.scope.as_ref(),
        );
        let id = manifest.artifact_id.clone();
        fs::create_dir_all(artifacts::version_dir(ws, &id, 1).unwrap())
            .unwrap();
        artifacts::commit_version(ws, &manifest).unwrap();
        id
    }

    /// Moves a file or folder of the workspace on disk.
    fn rename(dir: &tempfile::TempDir, from: &str, to: &str) {
        fs::rename(dir.path().join(from), dir.path().join(to)).unwrap();
    }

    fn summary(ws: &Workspace, id: &str) -> ArtifactSummary {
        artifacts::list(ws)
            .into_iter()
            .find(|one| one.id == id)
            .unwrap_or_else(|| panic!("no artifact {id}"))
    }

    #[test]
    fn a_path_inside_a_moved_folder_follows_and_other_paths_stay() {
        let moved = Move {
            from: "src",
            to: "pkg/src",
        };
        assert_eq!(moved.of("src").as_deref(), Some("pkg/src"));
        assert_eq!(moved.of("src/").as_deref(), Some("pkg/src/"));
        assert_eq!(moved.of("src/a/b.go").as_deref(), Some("pkg/src/a/b.go"));
        assert_eq!(moved.of("srcs/a.go"), None);
        assert_eq!(moved.of("lib/src"), None);
    }

    #[test]
    fn only_the_named_members_change_and_the_layout_stays() {
        let text = concat!(
            "{ \"nodes\": [\n",
            "  {\"id\": \"a\", \"refs\": [{\"path\" : \"src/a.go\", \"line\": 3}]},\n",
            "  {\"id\": \"b\", \"role\": \"says \\\"path\\\": \\\"src/a.go\\\"\"},\n",
            "  {\"id\": \"c\", \"refs\": [{\"path\": \"src/b.go\"}]} ] }\n",
        );
        let paths = Members::named("path");
        let moved = Move {
            from: "src/a.go",
            to: "lib/a \"x\".go",
        };
        let now = paths.replaced(text, &|path| moved.of(path)).unwrap();
        assert_eq!(
            now,
            text.replacen(
                "\"path\" : \"src/a.go\"",
                "\"path\" : \"lib/a \\\"x\\\".go\"",
                1
            )
        );
        assert_eq!(paths.replaced(text, &|_| None), None);
    }

    #[test]
    fn the_artifacts_of_a_moved_file_get_its_new_path_and_id() {
        let (dir, ws) = workspace();
        let companions = json!({ "companions": [{ "path": STORE }] });
        let visual =
            artifact(&ws, "visual", &[HANDLER], &[HANDLER, STORE], companions);
        let other = artifact(&ws, "visual", &[STORE], &[STORE], json!({}));
        let definition = concat!(
            "{\"nodes\": [\n",
            "  {\"id\": \"a\", \"refs\": [{\"path\": \"src/handler.go\", \"line\": 2}]},\n",
            "  {\"id\": \"b\", \"refs\": [{\"path\": \"src/store.go\", \"line\": 1}]}]}\n",
        );
        let src = artifacts::version_dir(&ws, &visual, 1).unwrap().join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("visual.json"), definition).unwrap();

        rename(&dir, HANDLER, "lib/handler.go");
        let done = relocate(&ws, HANDLER, "lib/handler.go").unwrap();

        let new_id = artifacts::artifact_id(
            ArtifactKind::Visual,
            &["lib/handler.go".to_string()],
        );
        assert_eq!(done.artifacts, 1);
        assert_eq!(
            done.ids,
            BTreeMap::from([(visual.clone(), new_id.clone())])
        );
        assert!(done.kept.is_empty());
        assert!(!artifacts::artifact_dir(&ws, &visual).unwrap().exists());
        let now = summary(&ws, &new_id);
        assert_eq!(now.subject, ["lib/handler.go"]);
        assert_eq!(now.sources, ["lib/handler.go", STORE]);
        assert!(!now.stale, "{:?}", now.stale_sources);
        let manifest = artifacts::read_manifest(&ws, &new_id, 1).unwrap();
        assert_eq!(manifest.artifact_id, new_id);
        assert!(manifest.source_sizes.contains_key("lib/handler.go"));
        assert_eq!(manifest.companions[0].path, STORE);
        let src = artifacts::version_dir(&ws, &new_id, 1).unwrap().join("src");
        assert_eq!(
            fs::read_to_string(src.join("visual.json")).unwrap(),
            definition.replace("src/handler.go", "lib/handler.go")
        );
        // The artifact of the other file is the same as before.
        assert_eq!(summary(&ws, &other).subject, [STORE]);

        // When the companion moves, the artifact keeps its id and names the
        // companion's new path.
        rename(&dir, STORE, "lib/store.go");
        let done = relocate(&ws, STORE, "lib/store.go").unwrap();
        assert_eq!(done.artifacts, 2);
        assert_eq!(done.ids.len(), 1);
        assert!(done.ids.contains_key(&other));
        let manifest = artifacts::read_manifest(&ws, &new_id, 1).unwrap();
        assert_eq!(manifest.companions[0].path, "lib/store.go");
        assert!(manifest.sources.contains_key("lib/store.go"));
        assert!(!artifacts::check(&ws, &new_id).unwrap().stale);
    }

    #[test]
    fn the_artifacts_in_a_moved_folder_follow_it() {
        let (dir, ws) = workspace();
        let folder =
            artifact(&ws, "map", &["src/"], &[HANDLER, STORE], json!({}));
        let file = artifact(&ws, "film", &[HANDLER], &[HANDLER], json!({}));

        rename(&dir, "src", "lib/src");
        let done = relocate(&ws, "src/", "lib/src").unwrap();

        assert_eq!(done.artifacts, 2);
        let folder_now = summary(&ws, &done.ids[&folder]);
        assert_eq!(folder_now.subject, ["lib/src/"]);
        assert_eq!(
            folder_now.sources,
            ["lib/src/handler.go", "lib/src/store.go"]
        );
        assert_eq!(
            summary(&ws, &done.ids[&file]).subject,
            ["lib/src/handler.go"]
        );
        assert!(artifacts::list_checked(&ws).iter().all(|one| !one.stale));
    }

    #[test]
    fn a_pipeline_and_the_discussions_name_the_new_path_and_ids() {
        let (dir, ws) = workspace();
        let scope = json!({
            "id": "submit", "path": HANDLER, "symbol": "Submit",
            "startLine": 1, "endLine": 2, "textHash": "sha256:0",
        });
        let handler =
            artifact(&ws, "visual", &[HANDLER], &[HANDLER], json!({}));
        let store = artifact(&ws, "visual", &[STORE], &[STORE], json!({}));
        let part = artifact(
            &ws,
            "visual",
            &[HANDLER],
            &[HANDLER],
            json!({ "scope": scope }),
        );
        let pipeline = artifact(
            &ws,
            "pipeline",
            &[HANDLER, STORE],
            &[HANDLER, STORE],
            json!({
                "parts": [
                    { "key": "handler", "artifact": handler, "version": 1 },
                    { "key": "store", "artifact": store, "version": 1 },
                ],
                "joins": [{
                    "fromArtifact": handler, "fromPort": "out:a",
                    "toArtifact": store, "toPort": "in:a",
                }],
            }),
        );
        let src = artifacts::version_dir(&ws, &pipeline, 1)
            .unwrap()
            .join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(
            src.join("pipeline.json"),
            format!("{{\"parts\": [{{\"artifact\": \"{handler}\"}}, {{\"artifact\": \"{store}\"}}]}}"),
        )
        .unwrap();
        let thread: threads::Thread = serde_json::from_value(json!({
            "schemaVersion": 1, "id": "t-1", "title": "Why?", "path": HANDLER,
            "scope": scope, "artifactId": part,
            "createdAt": "2026-12-01T10:00:00Z",
            "updatedAt": "2026-12-01T10:00:00Z",
            "messages": [{
                "role": "agent", "text": "See handler.go:2.",
                "createdAt": "2026-12-01T10:00:00Z",
                "about": { "artifactId": handler },
                "refs": [{ "text": "handler.go:2", "path": HANDLER, "line": 2 }],
                "notes": [{ "id": "t-1-1-1", "artifactId": handler, "text": "x" }],
            }],
        }))
        .unwrap();
        threads::save(&ws, &thread).unwrap();

        rename(&dir, HANDLER, "lib/handler.go");
        let done = relocate(&ws, HANDLER, "lib/handler.go").unwrap();

        assert_eq!(done.artifacts, 3);
        assert_eq!(done.threads, 1);
        assert!(!done.ids.contains_key(&store));
        let moved_part = summary(&ws, &done.ids[&part]);
        assert_eq!(moved_part.scope.unwrap().path, "lib/handler.go");
        assert_ne!(done.ids[&part], done.ids[&handler]);

        let pipeline_now = summary(&ws, &done.ids[&pipeline]);
        assert_eq!(pipeline_now.subject, ["lib/handler.go", STORE]);
        let parts: Vec<&str> = pipeline_now
            .parts
            .iter()
            .map(|p| p.artifact.as_str())
            .collect();
        assert_eq!(parts, [done.ids[&handler].as_str(), store.as_str()]);
        let manifest =
            artifacts::read_manifest(&ws, &pipeline_now.id, 1).unwrap();
        assert_eq!(manifest.joins[0].from_artifact, done.ids[&handler]);
        assert_eq!(manifest.joins[0].to_artifact, store);
        let src = artifacts::version_dir(&ws, &pipeline_now.id, 1)
            .unwrap()
            .join("src");
        assert_eq!(
            fs::read_to_string(src.join("pipeline.json")).unwrap(),
            format!(
                "{{\"parts\": [{{\"artifact\": \"{}\"}}, {{\"artifact\": \"{store}\"}}]}}",
                done.ids[&handler]
            )
        );

        let thread = threads::read(&ws, "t-1").unwrap();
        assert_eq!(thread.path, "lib/handler.go");
        assert_eq!(thread.scope.unwrap().path, "lib/handler.go");
        assert_eq!(thread.artifact_id.as_ref(), Some(&done.ids[&part]));
        let message = &thread.messages[0];
        assert_eq!(
            message.about.as_ref().unwrap().artifact_id.as_ref(),
            Some(&done.ids[&handler])
        );
        assert_eq!(message.refs[0].path, "lib/handler.go");
        assert_eq!(message.notes[0].artifact_id, done.ids[&handler]);
    }

    #[test]
    fn an_artifact_stays_when_the_new_path_has_one_of_its_kind() {
        let (dir, ws) = workspace();
        let old = artifact(&ws, "visual", &[HANDLER], &[HANDLER], json!({}));
        rename(&dir, HANDLER, "lib/handler.go");
        let made_after = artifact(
            &ws,
            "visual",
            &["lib/handler.go"],
            &["lib/handler.go"],
            json!({}),
        );

        let done = relocate(&ws, HANDLER, "lib/handler.go").unwrap();

        assert_eq!(done.artifacts, 0);
        assert_eq!(done.kept, ["visual of src/handler.go"]);
        assert_eq!(summary(&ws, &old).subject, [HANDLER]);
        assert_eq!(summary(&ws, &made_after).subject, ["lib/handler.go"]);
    }

    #[test]
    fn locating_a_file_checks_both_paths_first() {
        let (dir, ws) = workspace();
        let visual = artifact(&ws, "visual", &[HANDLER], &[HANDLER], json!({}));
        let code =
            |from: &str, to: &str| locate(&ws, from, to).unwrap_err().code;
        assert_eq!(code(HANDLER, STORE), "still_there");
        rename(&dir, HANDLER, "lib/handler.go");
        assert_eq!(code(HANDLER, "lib/missing.go"), "not_found");
        assert_eq!(code(HANDLER, "lib"), "wrong_kind");
        assert_eq!(code("gone/", "lib/handler.go"), "wrong_kind");
        assert_eq!(summary(&ws, &visual).subject, [HANDLER]);

        let done = locate(&ws, HANDLER, "lib/handler.go").unwrap();
        assert_eq!(
            summary(&ws, &done.ids[&visual]).subject,
            ["lib/handler.go"]
        );
    }

    #[test]
    fn a_file_with_the_same_name_and_content_is_a_candidate() {
        let (dir, ws) = workspace();
        artifact(&ws, "visual", &[HANDLER], &[HANDLER], json!({}));
        fs::create_dir_all(dir.path().join("other")).unwrap();
        fs::write(dir.path().join("other/handler.go"), "package b\n").unwrap();
        rename(&dir, HANDLER, "lib/handler.go");
        // The index of the files is made again, as the watcher of the
        // folder has it made after a change.
        let ws = Workspace::open(dir.path()).unwrap();
        ws.start_indexing();
        while !ws.index_complete() {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }

        assert_eq!(candidates(&ws, HANDLER), ["lib/handler.go"]);
        assert!(candidates(&ws, "src/").is_empty());
        assert!(candidates(&ws, "src/unknown.go").is_empty());
    }
}
