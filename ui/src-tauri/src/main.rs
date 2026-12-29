// Keeps a console window from opening next to the app on Windows in release
// builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `ssh` starts this program to ask the user for a password.
    if codjiva_app::answered_ssh() {
        return;
    }
    codjiva_app::run()
}
