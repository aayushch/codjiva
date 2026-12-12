//! The `codjiva://` URL scheme, which serves built artifacts to the sandboxed
//! frame.
//!
//! The frame that shows an artifact has no access to the app. It can only load
//! pages from this scheme, and every page is sent with a policy that blocks all
//! network requests.
//!
//! The only path is `/artifact/<id>/<version>`: a built version of an
//! artifact of the folder that is open in the window whose frame asks.

use crate::AppState;
use codjiva_core::artifacts;
use tauri::http::{Response, StatusCode};

fn page(html: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::OK)
        .header("Content-Type", "text/html; charset=utf-8")
        .header(
            "Content-Security-Policy",
            codjiva_build::CONTENT_SECURITY_POLICY,
        )
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(html.as_bytes().to_vec())
        .expect("a response with fixed headers is valid")
}

fn not_found() -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(b"Not found".to_vec())
        .expect("a response with fixed headers is valid")
}

/// Reads the page of `artifact/<id>/<version>` from the folder that is open
/// in the window `label`. The id and the version number are checked by the
/// artifact store, so no other file can be reached through this path.
fn artifact_page(state: &AppState, label: &str, rest: &str) -> Option<String> {
    let (id, version) = rest.split_once('/')?;
    let version: u32 = version.parse().ok()?;
    let workspace = state.windows.of(label).ok()?.workspace().ok()?;
    artifacts::read_page(&workspace, id, version).ok()
}

/// Answers one request of the window `label`. `path` is the path part of
/// the requested URL.
pub fn respond(state: &AppState, label: &str, path: &str) -> Response<Vec<u8>> {
    match path
        .trim_matches('/')
        .strip_prefix("artifact/")
        .and_then(|rest| artifact_page(state, label, rest))
    {
        Some(html) => page(&html),
        None => not_found(),
    }
}
