//! The builds of the program that runs on remote machines (`codjiva-helper`).
//!
//! They are not a part of the app. The app that is installed downloads the
//! build for a machine from its own release on GitHub, when that machine is
//! connected for the first time, and keeps it for the next machines.
//!
//! A download is used only when its signature is right. It is signed with the
//! key that signs the updates of the app. The signature also covers the name
//! of the file and the version of the app, so that an older build or one for
//! another system is not taken.
//!
//! An app that was not built by the release workflow never downloads. Its
//! code can be another one than that of the release with the same version. It
//! takes the build from the folder `helpers` of the settings folder, or in a
//! debug build from the folder of the app itself.

use codjiva_remote::ssh::{Helpers, Target};
use flate2::read::GzDecoder;
use minisign_verify::{PublicKey, Signature};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Set by the release workflow while it builds the app.
const IS_RELEASE: bool = option_env!("CODJIVA_RELEASE").is_some();

const RELEASES: &str = "https://github.com/aayushch/codjiva/releases/download";

pub struct ReleasedHelpers {
    /// The folder `helpers` of the settings folder.
    pub folder: PathBuf,
    /// The public key of the updater, as `tauri.conf.json` has it.
    pub key: String,
    pub runtime: tokio::runtime::Handle,
}

/// The name of the file for `target` in the release.
fn asset(target: Target) -> String {
    format!("codjiva-helper-{VERSION}-{}.gz", target.name())
}

/// The text inside a text in base 64. The keys and signatures of the updater
/// are written that way.
fn from_base64(text: &str) -> Result<String, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .map_err(|error| error.to_string())?;
    String::from_utf8(bytes).map_err(|error| error.to_string())
}

/// Checks that `file` is the file `name` of this version of the app, signed
/// with `key`.
fn check(
    file: &[u8],
    signature: &str,
    name: &str,
    key: &str,
) -> Result<(), String> {
    let key = PublicKey::decode(&from_base64(key)?)
        .map_err(|error| error.to_string())?;
    let signature = Signature::decode(&from_base64(signature)?)
        .map_err(|error| error.to_string())?;
    key.verify(file, &signature, false)
        .map_err(|error| error.to_string())?;
    // The signature covers this comment as well.
    let parts: Vec<&str> = signature.trusted_comment().split('\t').collect();
    let wanted_name = format!("file:{name}");
    let wanted_version = format!("version:{VERSION}");
    let is_this_file = parts.contains(&wanted_name.as_str());
    let is_this_version = parts.contains(&wanted_version.as_str());
    if !is_this_file || !is_this_version {
        return Err("It is signed for another file or version.".to_string());
    }
    Ok(())
}

fn unpack(file: &[u8]) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    GzDecoder::new(file)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    Ok(bytes)
}

impl ReleasedHelpers {
    /// A build the user put into the folder `helpers`, or in a debug build
    /// the one for this computer beside the app.
    fn own_build(&self, target: Target) -> Option<PathBuf> {
        let name = format!("codjiva-helper-{}", target.name());
        let given = self.folder.join(&name);
        if given.is_file() {
            return Some(given);
        }
        if !cfg!(debug_assertions) {
            return None;
        }
        let (system, processor) =
            (std::env::consts::OS, std::env::consts::ARCH);
        if target.name() != format!("{system}-{processor}") {
            return None;
        }
        let beside = std::env::current_exe().ok()?;
        let beside = beside.parent()?.join("codjiva-helper");
        beside.is_file().then_some(beside)
    }

    fn kept(&self, name: &str) -> PathBuf {
        self.folder.join(name)
    }

    /// Removes the downloads of other versions.
    fn remove_older(&self) {
        let Ok(entries) = std::fs::read_dir(&self.folder) else {
            return;
        };
        let ours = format!("codjiva-helper-{VERSION}-");
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_download = name.ends_with(".gz") || name.ends_with(".sig");
            if is_download && !name.starts_with(&ours) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    /// The file `name` of the release, from the last download or from GitHub.
    fn download(&self, name: &str) -> Result<Vec<u8>, String> {
        let signature_name = format!("{name}.sig");
        let read = |name: &str| std::fs::read(self.kept(name)).ok();
        if let Some((file, signature)) = read(name).zip(read(&signature_name)) {
            let signature = String::from_utf8_lossy(&signature);
            if check(&file, &signature, name, &self.key).is_ok() {
                return Ok(file);
            }
        }
        let address = format!("{RELEASES}/v{VERSION}/{name}");
        let explain = |error: String| {
            format!(
                "The program for this machine could not be downloaded from \
                 {address}. {error}"
            )
        };
        let (file, signature) = self
            .runtime
            .block_on(async {
                let client = reqwest::Client::new();
                let get = |address: String| {
                    let client = client.clone();
                    async move {
                        let answer = client.get(address).send().await?;
                        answer.error_for_status()?.bytes().await
                    }
                };
                let signature = get(format!("{address}.sig")).await?;
                let file = get(address.clone()).await?;
                Ok((file, signature))
            })
            .map_err(|error: reqwest::Error| explain(error.to_string()))?;
        let text = String::from_utf8_lossy(&signature);
        check(&file, &text, name, &self.key).map_err(|error| {
            explain(format!("Its signature is not right: {error}"))
        })?;
        // A download that cannot be kept is made again the next time.
        if std::fs::create_dir_all(&self.folder).is_ok() {
            self.remove_older();
            let _ = std::fs::write(self.kept(name), &file);
            let _ = std::fs::write(self.kept(&signature_name), &signature);
        }
        Ok(file.to_vec())
    }
}

fn hash(file: &Path) -> Result<String, String> {
    let bytes = std::fs::read(file).map_err(|error| error.to_string())?;
    let digest = Sha256::digest(&bytes);
    Ok(digest.iter().take(8).map(|b| format!("{b:02x}")).collect())
}

impl Helpers for ReleasedHelpers {
    fn name(&self, target: Target) -> Result<String, String> {
        if let Some(own) = self.own_build(target) {
            // Two builds made while working on the app have the same version,
            // so the name has a part that comes from the content.
            let hash = hash(&own)?;
            return Ok(format!("{VERSION}-{}-{hash}", target.name()));
        }
        if !IS_RELEASE {
            return Err(format!(
                "This build of Codjiva has no program for {}. Put one called \
                 codjiva-helper-{} into the folder {}.",
                target.name(),
                target.name(),
                self.folder.display()
            ));
        }
        Ok(format!("{VERSION}-{}", target.name()))
    }

    fn bytes(&self, target: Target) -> Result<Vec<u8>, String> {
        if let Some(own) = self.own_build(target) {
            return std::fs::read(own).map_err(|error| error.to_string());
        }
        unpack(&self.download(&asset(target))?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_without_a_right_signature_is_refused() {
        let config = include_str!("../../tauri.conf.json");
        let config: serde_json::Value = serde_json::from_str(config).unwrap();
        let key = config["plugins"]["updater"]["pubkey"].as_str().unwrap();
        // The key of the app can be read.
        PublicKey::decode(&from_base64(key).unwrap()).unwrap();
        for signature in ["", "bm90IGEgc2lnbmF0dXJl", "%"] {
            assert!(check(b"file", signature, "name", key).is_err());
        }
    }

    /// The key and the signature are the example in the documentation of
    /// Minisign. The signature is right for the file `test` with the content
    /// `test`, and names no version.
    #[test]
    fn a_right_signature_for_another_version_is_refused() {
        use base64::Engine;
        let base64 =
            |text: &str| base64::engine::general_purpose::STANDARD.encode(text);
        let key = base64(
            "untrusted comment: example\n\
             RWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3",
        );
        let signature = base64(
            "untrusted comment: signature from minisign secret key\n\
             RUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/\
             z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\n\
             trusted comment: timestamp:1633700835\tfile:test\tprehashed\n\
             wLMDjy9FLAuxZ3q4NlEvkgtyhrr0gtTu6KC4KBJdITbbOeAi1zBIYo0v4iTgt8\
             jJpIidRJnp94ABQkJAgAooBQ==",
        );
        let refused = check(b"test", &signature, "test", &key).unwrap_err();
        assert!(refused.contains("another file or version"), "{refused}");
        let changed = check(b"tesT", &signature, "test", &key).unwrap_err();
        assert!(!changed.contains("another file"), "{changed}");
    }

    #[test]
    fn a_build_in_the_folder_is_taken_and_named_after_its_content() {
        let folder = tempfile::tempdir().unwrap();
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let helpers = ReleasedHelpers {
            folder: folder.path().to_path_buf(),
            key: String::new(),
            runtime: runtime.handle().clone(),
        };
        assert!(helpers.name(Target::LinuxArm).is_err());
        let file = folder.path().join("codjiva-helper-linux-aarch64");
        std::fs::write(&file, "one").unwrap();
        let first = helpers.name(Target::LinuxArm).unwrap();
        assert_eq!(helpers.bytes(Target::LinuxArm).unwrap(), b"one");
        std::fs::write(&file, "two").unwrap();
        assert_ne!(helpers.name(Target::LinuxArm).unwrap(), first);
    }
}
