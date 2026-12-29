//! The folders of this machine, for the dialog in which the user picks the
//! one to open. The dialog of the operating system shows only the user's own
//! computer.

use crate::commands::{on_a_thread, read_args};
use codjiva_core::error::{AppError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

#[derive(Deserialize)]
struct Args {
    /// The full path of the folder to list. `None` is the user's home folder.
    path: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Folders {
    /// The full path of the folder that is listed.
    path: String,
    /// The full path of the folder it is in, or `None` for `/`.
    parent: Option<String>,
    /// The names of the folders in it, in the order of the alphabet. The
    /// names that start with a dot come last.
    names: Vec<String>,
}

fn list_folder(path: Option<String>) -> Result<Folders> {
    let wanted = match path {
        Some(path) => PathBuf::from(path),
        None => PathBuf::from(std::env::var_os("HOME").unwrap_or("/".into())),
    };
    let folder = std::fs::canonicalize(&wanted)
        .map_err(|error| AppError::io("open that folder", error))?;
    let entries = std::fs::read_dir(&folder)
        .map_err(|error| AppError::io("open that folder", error))?;
    let mut names: Vec<String> = entries
        .flatten()
        // `is_dir` follows a link, so a link to a folder can be picked too.
        .filter(|entry| entry.path().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort_by_key(|name| (name.starts_with('.'), name.to_lowercase()));
    let parent = folder.parent().map(|p| p.to_string_lossy().into_owned());
    Ok(Folders {
        path: folder.to_string_lossy().into_owned(),
        parent,
        names,
    })
}

pub async fn list(args: Value) -> Result<Vec<u8>> {
    let args: Args = read_args(args)?;
    on_a_thread(move || list_folder(args.path)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_folders_are_listed_and_hidden_ones_come_last() {
        let root = tempfile::tempdir().unwrap();
        for name in [".git", "Shop", "api"] {
            std::fs::create_dir(root.path().join(name)).unwrap();
        }
        std::fs::write(root.path().join("a.txt"), "").unwrap();
        let path = root.path().to_string_lossy().into_owned();
        let listed = list_folder(Some(path)).unwrap();
        assert_eq!(listed.names, ["api", "Shop", ".git"]);
        assert!(listed.parent.is_some());
        assert!(list_folder(Some("/no/such/folder".into())).is_err());
        assert_eq!(list_folder(Some("/".into())).unwrap().parent, None);
    }
}
