//! The Codjiva program that runs on a remote machine.
//!
//! The app copies it there and starts it through `ssh`. It runs in two
//! processes.
//!   - `attach <folder>` is what `ssh` runs. It starts the second process
//!     when it does not run yet, and then copies bytes between `ssh` and that
//!     process. It ends with the connection.
//!   - `serve <folder>` holds the open folders and everything that runs for
//!     them (see `server.rs`). It goes on when the connection is lost.
//!
//! The two talk through a socket in `<folder>`, which only the user can
//! open. The program listens on no port of the network.
//!
//! Remote machines with Windows are not supported. There this program is
//! built only because it is a part of the workspace, and it does nothing.

#[cfg(unix)]
mod commands;
#[cfg(unix)]
mod folders;
#[cfg(unix)]
mod models;
#[cfg(unix)]
mod server;
#[cfg(unix)]
mod start;
#[cfg(unix)]
mod terminals;

#[cfg(not(unix))]
fn main() {
    eprintln!("codjiva-helper does not run on this system");
    std::process::exit(1);
}

#[cfg(unix)]
fn main() {
    use std::path::Path;

    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let words: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let done = match words.as_slice() {
        ["--version"] => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        ["attach", folder] => start::attach(Path::new(folder)),
        ["serve", folder, survives] => {
            start::serve(Path::new(folder), *survives == "survives")
        }
        _ => Err("usage: codjiva-helper attach <folder>".into()),
    };
    if let Err(error) = done {
        eprintln!("codjiva-helper: {error}");
        std::process::exit(1);
    }
}
