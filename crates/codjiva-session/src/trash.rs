//! Moving files and folders to the trash.

use crate::session::Session;
use codjiva_core::error::{AppError, Result};
use std::path::PathBuf;

impl Session {
    /// Moves a file or folder of the workspace to the trash of the operating
    /// system. A folder goes there with everything in it. The user can take
    /// it out of the trash again.
    pub fn trash(&self, rel_path: &str) -> Result<()> {
        to_trash(self.workspace()?.removable(rel_path)?)
    }
}

/// Moves the file or folder at `path` to the trash of the operating system.
///
/// The work is done on a new thread, and this function waits for it. On
/// Windows the trash is reached through COM, which a thread sets up once
/// in one of two modes. A new thread has no mode yet, so the mode the
/// `trash` crate asks for is always accepted.
///
/// On macOS the file manager of the system moves the item
/// (`NSFileManager`), and the Finder is not asked. Asking the Finder would
/// make macOS ask the user to let Codjiva control the Finder.
fn to_trash(path: PathBuf) -> Result<()> {
    let failed = |detail: String| {
        AppError::new("trash_failed", "Could not move that to the Trash.")
            .with_detail(detail)
    };
    let moved = std::thread::spawn(move || {
        #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
        let mut trash = trash::TrashContext::default();
        #[cfg(target_os = "macos")]
        {
            use trash::macos::{DeleteMethod, TrashContextExtMacos};
            trash.set_delete_method(DeleteMethod::NsFileManager);
        }
        trash.delete(&path)
    })
    .join();
    match moved {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(failed(error.to_string())),
        Err(_) => Err(failed("The thread that moves it stopped.".into())),
    }
}
