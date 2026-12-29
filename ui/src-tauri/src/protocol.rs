//! The `codjiva://` URL scheme, which serves built artifacts to the sandboxed
//! frame.
//!
//! The frame that shows an artifact has no access to the app. It can only load
//! pages from this scheme, and every page is sent with a policy that blocks all
//! network requests.
//!
//! The only path is `/artifact/<id>/<version>`: a built version of an
//! artifact of the folder that is open in the window whose frame asks.
//!
//! Every page is sent with one script added to it, [`NO_CONTEXT_MENU`],
//! which keeps the webview's own context menu from opening over the page.

use crate::{remote, AppState};
use codjiva_core::artifacts;
use tauri::http::{Response, StatusCode};

/// A script that cancels every right-click in the page it is in, so that
/// the webview's own context menu does not open there.
///
/// The app cancels the right-clicks of its window itself (ContextMenu.svelte
/// in the interface). The page of an artifact is shown in a frame, which is
/// a document of its own, and its right-clicks do not reach the window. So
/// the page has to cancel them.
///
/// The script is added when the page is sent to the frame. It is not in the
/// file of the artifact, so an exported artifact that is opened in a
/// browser keeps the menu of that browser.
const NO_CONTEXT_MENU: &str = "<script>addEventListener('contextmenu',\
    function(event){event.preventDefault()},true)</script>";

/// The bytes of the page `html` with [`NO_CONTEXT_MENU`] added.
///
/// The script goes directly after the `<head>` tag, so that it is in place
/// before anything of the page is drawn. A page without a `<head>` tag gets
/// it at its end, where it does not come before the `<!DOCTYPE>` line.
fn with_no_context_menu(html: &str) -> Vec<u8> {
    const HEAD: &str = "<head>";
    let at = match html.find(HEAD) {
        Some(start) => start + HEAD.len(),
        None => html.len(),
    };
    let mut bytes = Vec::with_capacity(html.len() + NO_CONTEXT_MENU.len());
    bytes.extend_from_slice(&html.as_bytes()[..at]);
    bytes.extend_from_slice(NO_CONTEXT_MENU.as_bytes());
    bytes.extend_from_slice(&html.as_bytes()[at..]);
    bytes
}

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
        .body(with_no_context_menu(html))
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
    let window = state.windows.of(label).ok()?;
    if window.machine().is_some() {
        return remote::artifact_page(&window, id, version);
    }
    let workspace = window.workspace().ok()?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_script_goes_directly_after_the_head_tag() {
        let html = "<!DOCTYPE html>\n<html>\n<head>\n<title>t</title>";
        let sent = String::from_utf8(with_no_context_menu(html)).unwrap();
        assert_eq!(
            sent,
            format!(
                "<!DOCTYPE html>\n<html>\n<head>{NO_CONTEXT_MENU}\n<title>t</title>"
            )
        );
    }

    #[test]
    fn a_page_without_a_head_tag_gets_the_script_at_its_end() {
        let sent =
            String::from_utf8(with_no_context_menu("<p>text</p>")).unwrap();
        assert_eq!(sent, format!("<p>text</p>{NO_CONTEXT_MENU}"));
    }
}
