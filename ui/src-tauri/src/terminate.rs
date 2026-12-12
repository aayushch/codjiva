//! Asking about changes that are not saved when macOS tells the app to
//! end.
//!
//! macOS tells an app to end when the user chooses "Quit" in the menu of
//! its icon in the Dock, and when the user logs out, restarts or shuts
//! down. Before it ends the app, it asks the delegate of the app whether
//! the app may end, by calling its method `applicationShouldTerminate:`.
//! A delegate without that method is taken to say yes.
//!
//! The delegate of the app belongs to the library that makes the windows
//! (`tao`), and has no such method. `install` adds one to its class. The
//! method says no while a window holds changes that are not saved, and
//! starts the same questions that "Quit" in the menu bar starts (see
//! `windows::quit`). The app ends after them when the user has saved the
//! changes or chosen to drop them.

use objc2::ffi;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{class, msg_send, sel};
use std::sync::OnceLock;
use tauri::AppHandle;

use crate::windows;

/// What `applicationShouldTerminate:` answers, as macOS numbers the
/// answers: the app must not end, or the app may end now.
const TERMINATE_CANCEL: usize = 0;
const TERMINATE_NOW: usize = 1;

/// The app, for `should_terminate`, which macOS calls without it.
static APP: OnceLock<AppHandle> = OnceLock::new();

/// The method `applicationShouldTerminate:` of the delegate of the app.
///   - The app may end at once when no window holds changes that are not
///     saved, and when the app is ending already.
///   - Otherwise the app must not end now. Every window with such changes
///     asks the user about them, and the app ends after that unless the
///     user answers "Cancel" in one of them.
extern "C-unwind" fn should_terminate(
    _delegate: &AnyObject,
    _selector: Sel,
    _sender: *mut AnyObject,
) -> usize {
    let Some(app) = APP.get() else {
        return TERMINATE_NOW;
    };
    if windows::may_end(app) {
        return TERMINATE_NOW;
    }
    windows::quit(app);
    TERMINATE_CANCEL
}

/// The delegate of the app, or null when the app has none.
fn delegate() -> *mut AnyObject {
    // SAFETY: `sharedApplication` and `delegate` take no arguments and
    // return an object or null. This runs on the main thread, which is the
    // thread these two methods must be called on.
    unsafe {
        let shared: *mut AnyObject =
            msg_send![class!(NSApplication), sharedApplication];
        if shared.is_null() {
            return std::ptr::null_mut();
        }
        msg_send![shared, delegate]
    }
}

/// Adds the method `applicationShouldTerminate:` to the class of the
/// delegate of the app. It must be called on the main thread, after the
/// app has its delegate, which is the case when Tauri sets the app up.
/// Nothing is added when the app has no delegate, or when the class has
/// that method already.
pub fn install(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let delegate = delegate();
    if delegate.is_null() {
        return;
    }
    // SAFETY: `delegate` is a live object, so it has a class. The function
    // that is added has the arguments and the answer that the type string
    // names: it answers an unsigned integer (`Q`), and takes the object
    // (`@`), the selector (`:`) and one object (`@`).
    unsafe {
        let class: *const AnyClass = (*delegate).class();
        let method: Imp = std::mem::transmute::<
            extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize,
            Imp,
        >(should_terminate);
        ffi::class_addMethod(
            class.cast_mut(),
            sel!(applicationShouldTerminate:),
            method,
            c"Q@:@".as_ptr(),
        );
    }
}

/// Tells the app to end, as macOS does for "Quit" in the menu of the icon
/// in the Dock. It must be called on the main thread. The self-check uses
/// it.
pub fn terminate() {
    // SAFETY: `terminate:` takes one object, which may be null, and
    // answers nothing. This runs on the main thread.
    unsafe {
        let shared: *mut AnyObject =
            msg_send![class!(NSApplication), sharedApplication];
        if !shared.is_null() {
            let nobody: *mut AnyObject = std::ptr::null_mut();
            let _: () = msg_send![shared, terminate: nobody];
        }
    }
}
