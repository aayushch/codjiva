//! Passes the questions of `ssh` on to the user.
//!
//! `ssh` has no terminal here, so it cannot ask for a password itself. It
//! starts the program that the variable `SSH_ASKPASS` names, gives it the
//! question as an argument, and reads the answer from its output. That
//! program is this app, started a second time (see `answered_ssh`). It passes
//! the question to the app that is running and prints what the user typed.
//!
//! The two talk over a connection on this computer only. The running app
//! gives the second one the port and a secret in its environment, so that no
//! other program can ask the user anything. The answer is kept nowhere.

use codjiva_core::error::{AppError, Result};
use codjiva_remote::ssh::Askpass;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::Arc;

/// The variable that says where the running app listens: the port, the secret
/// and the name of the window that is connecting, with a space between them.
const VARIABLE: &str = "CODJIVA_ASKPASS";

/// A question of `ssh`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Question {
    secret: String,
    /// The window in which the user is connecting.
    pub window: String,
    /// The words of `ssh`, such as `ada@build's password:`.
    pub text: String,
    /// What `ssh` wants, as it says in the variable `SSH_ASKPASS_PROMPT`:
    /// `confirm` for yes or no, `none` for a text that needs no answer, such
    /// as that a security key has to be touched, and otherwise empty.
    pub kind: String,
}

/// Asks the user a question, and returns the answer. `None` means that the
/// user closed the question. The second argument returns when nobody waits for
/// the answer any more.
pub type Ask = Arc<
    dyn Fn(Question, Box<dyn FnOnce() + Send>) -> Option<String> + Send + Sync,
>;

pub struct Askpasses {
    port: u16,
    secret: String,
}

fn secret() -> Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|error| {
        AppError::new("no_secret", "The system gave no random number.")
            .with_detail(error)
    })?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// Reads one question from `stream`, asks it and writes the answer back.
fn answer(stream: &TcpStream, secret: &str, ask: &Ask) -> Option<()> {
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).ok()?;
    let question: Question = serde_json::from_str(&line).ok()?;
    if question.secret != secret {
        return None;
    }
    // The process that asks sends nothing more. A read therefore returns when
    // it has ended.
    let mut waiting = stream.try_clone().ok()?;
    let gone = Box::new(move || {
        let _ = waiting.read(&mut [0]);
    });
    let answer = serde_json::to_string(&ask(question, gone)).ok()?;
    let mut stream = stream;
    writeln!(stream, "{answer}").ok()
}

impl Askpasses {
    /// Starts to listen for questions, which are asked with `ask`.
    pub fn listen(ask: Ask) -> Result<Askpasses> {
        let failed =
            |error| AppError::io("listen for the questions of ssh", error);
        let listener =
            TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).map_err(failed)?;
        let port = listener.local_addr().map_err(failed)?.port();
        let secret = secret()?;
        let expected = secret.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let ask = Arc::clone(&ask);
                let expected = expected.clone();
                // The user can take long, and another machine can ask
                // meanwhile.
                std::thread::spawn(move || answer(&stream, &expected, &ask));
            }
        });
        Ok(Askpasses { port, secret })
    }

    /// What `ssh` needs to ask in the window `window`.
    pub fn for_window(&self, window: &str) -> Result<Askpass> {
        let program = std::env::current_exe().map_err(|error| {
            AppError::io("find the program of the app", error)
        })?;
        let value = format!("{} {} {window}", self.port, self.secret);
        Ok(Askpass {
            program,
            env: vec![(VARIABLE.to_string(), value)],
        })
    }
}

/// Passes the question of `ssh` in the arguments of this process to the app
/// that is running, and returns the answer.
fn pass_on(value: &str) -> Option<String> {
    let mut parts = value.splitn(3, ' ');
    let port: u16 = parts.next()?.parse().ok()?;
    let question = Question {
        secret: parts.next()?.to_string(),
        window: parts.next()?.to_string(),
        text: std::env::args().skip(1).collect::<Vec<_>>().join(" "),
        kind: std::env::var("SSH_ASKPASS_PROMPT").unwrap_or_default(),
    };
    let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).ok()?;
    writeln!(stream, "{}", serde_json::to_string(&question).ok()?).ok()?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).ok()?;
    serde_json::from_str::<Option<String>>(&line).ok()?
}

/// Does the work of the program `SSH_ASKPASS` when `ssh` started this process
/// for that. Returns false when the user started the app.
pub fn answered_ssh() -> bool {
    let Ok(value) = std::env::var(VARIABLE) else {
        return false;
    };
    match pass_on(&value) {
        Some(answer) => println!("{answer}"),
        // `ssh` takes a failure for a question that was closed.
        None => std::process::exit(1),
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(port: u16, secret: &str) -> String {
        let question = Question {
            secret: secret.to_string(),
            window: "main".to_string(),
            text: "Password:".to_string(),
            kind: String::new(),
        };
        let mut stream =
            TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        writeln!(stream, "{}", serde_json::to_string(&question).unwrap())
            .unwrap();
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).unwrap();
        line.trim().to_string()
    }

    #[test]
    fn only_a_question_with_the_secret_is_asked() {
        let user: Ask = Arc::new(|question, _gone| {
            assert_eq!(question.text, "Password:");
            Some("se\"same".to_string())
        });
        let askpasses = Askpasses::listen(user).unwrap();
        assert_eq!(ask(askpasses.port, &askpasses.secret), "\"se\\\"same\"");
        assert_eq!(ask(askpasses.port, "a guess"), "");
        assert_ne!(secret().unwrap(), secret().unwrap());
    }
}
