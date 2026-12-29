//! The language servers and the formatters of the open folder.

use crate::event::Event;
use crate::session::{no_folder, Session};
use codjiva_core::error::Result;
use codjiva_core::format::Formatters;
use codjiva_core::lsp::Lsp;
use codjiva_core::workspace::Workspace;
use std::sync::Arc;

impl Session {
    /// Makes the language servers of the folder `ws`, which is about to be
    /// opened, and looks for the installed servers on a thread of its own.
    /// Looking for them reads the environment of the user's login shell,
    /// which can take a few seconds the first time, and starts each program
    /// that is found once.
    pub(crate) fn begin_language_servers(&self, ws: &Workspace) {
        let tell = Arc::clone(&self.tell);
        let lsp = Lsp::new(
            ws.root(),
            Box::new(move |report| tell(&Event::LspChanged(report))),
        );
        let old = self
            .lsp
            .lock()
            .expect("the lock is not poisoned")
            .replace(lsp.clone());
        if let Some(old) = old {
            old.close_all();
        }
        let shared = Arc::clone(&self.shared);
        std::thread::Builder::new()
            .name("lsp-detect".to_string())
            .spawn(move || lsp.detect(&shared.env()))
            .expect("a thread can be started");
    }

    /// Ends the language servers of the open folder.
    pub(crate) fn end_language_servers(&self) {
        let old = self.lsp.lock().expect("the lock is not poisoned").take();
        if let Some(old) = old {
            old.close_all();
        }
    }

    /// The language servers of the open folder.
    pub fn language_servers(&self) -> Result<Lsp> {
        self.lsp
            .lock()
            .expect("the lock is not poisoned")
            .clone()
            .ok_or_else(no_folder)
    }

    /// Makes the formatters of the folder `ws`, which is about to be opened.
    /// Nothing is looked for yet.
    pub(crate) fn begin_formatters(&self, ws: &Workspace) {
        *self.formatters.lock().expect("the lock is not poisoned") =
            Some(Arc::new(Formatters::new(ws.root())));
    }

    /// The formatters of the open folder.
    pub fn formatters(&self) -> Result<Arc<Formatters>> {
        self.formatters
            .lock()
            .expect("the lock is not poisoned")
            .clone()
            .ok_or_else(no_folder)
    }
}
