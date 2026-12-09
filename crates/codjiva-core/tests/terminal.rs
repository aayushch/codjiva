//! The shells of the terminal panel, run for real in a pseudo terminal.
//!
//! These tests start programs of macOS and Linux (`sh`, `cat`, `yes`,
//! `stty`), so they are built for those systems only.
//!
//! The last test only runs when the environment variable
//! `CODJIVA_TERMINAL_FLOOD` gives a number of seconds. It then lets `yes`
//! print without end for that long, with an interface that draws at once,
//! and prints how much was read and in how many pieces:
//!
//!   CODJIVA_TERMINAL_FLOOD=3 cargo test --release -p codjiva-core --test
//!   terminal -- --nocapture
#![cfg(unix)]

use codjiva_core::terminal::{
    Launch, Output, Shell, Terminals, BATCH_WAIT, HIGH_WATER, LOW_WATER,
};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// What a terminal gave to its sink so far.
#[derive(Default)]
struct Seen {
    data: Vec<u8>,
    /// How many times the sink was called with data.
    pieces: usize,
    /// The exit code, once the end of the shell was given.
    exit: Option<Option<u32>>,
    /// True when data was given after the end of the shell.
    data_after_exit: bool,
}

impl Seen {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.data).into_owned()
    }
}

/// Starts `sh -c <script>` in a terminal of 80 by 24 characters. Answers
/// the number of the terminal and what its sink has seen.
fn start(terminals: &Terminals, script: &str) -> (u32, Arc<Mutex<Seen>>) {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let sink = Arc::clone(&seen);
    let env: BTreeMap<String, String> = [
        ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
        ("TERM", "xterm-256color"),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_string(), value.to_string()))
    .collect();
    let id = terminals
        .open(
            Launch {
                shell: Shell {
                    program: "/bin/sh".into(),
                    args: vec!["-c".into(), script.into()],
                },
                cwd: std::env::temp_dir(),
                env,
                cols: 80,
                rows: 24,
            },
            Box::new(move |output| {
                let mut seen = sink.lock().unwrap();
                match output {
                    Output::Data(bytes) => {
                        seen.data_after_exit |= seen.exit.is_some();
                        seen.data.extend_from_slice(&bytes);
                        seen.pieces += 1;
                    }
                    Output::Exit(code) => seen.exit = Some(code),
                }
            }),
        )
        .expect("the shell starts");
    (id, seen)
}

/// Waits until `done` is true of what the sink has seen, for at most
/// `limit`. Answers whether it became true.
fn wait_for(
    seen: &Arc<Mutex<Seen>>,
    limit: Duration,
    done: impl Fn(&Seen) -> bool,
) -> bool {
    let start = Instant::now();
    loop {
        if done(&seen.lock().unwrap()) {
            return true;
        }
        if start.elapsed() > limit {
            return false;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

const SOON: Duration = Duration::from_secs(5);

#[test]
fn what_a_shell_prints_is_given_before_its_end() {
    let terminals = Terminals::default();
    let (_, seen) = start(&terminals, "printf 'hello there'; exit 3");
    assert!(wait_for(&seen, SOON, |seen| seen.exit.is_some()));
    let seen = seen.lock().unwrap();
    assert_eq!(seen.text(), "hello there");
    assert_eq!(seen.exit, Some(Some(3)));
    assert!(!seen.data_after_exit);
    drop(seen);
    assert!(wait_until(|| terminals.count() == 0));
}

/// Waits a short time for `done` to become true.
fn wait_until(done: impl Fn() -> bool) -> bool {
    let start = Instant::now();
    while start.elapsed() < SOON {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

#[test]
fn what_is_written_reaches_the_program() {
    let terminals = Terminals::default();
    let (id, seen) = start(&terminals, "read line; echo \"got $line\"");
    terminals.write(id, b"abc\n").unwrap();
    assert!(wait_for(&seen, SOON, |seen| seen.exit.is_some()));
    let seen = seen.lock().unwrap();
    assert!(seen.text().contains("got abc"), "{:?}", seen.text());
    assert_eq!(seen.exit, Some(Some(0)));
}

#[test]
fn a_program_sees_the_new_size_after_a_resize() {
    let terminals = Terminals::default();
    let (id, seen) = start(&terminals, "read go; stty size");
    terminals.resize(id, 100, 30).unwrap();
    terminals.write(id, b"\n").unwrap();
    assert!(wait_for(&seen, SOON, |seen| seen.exit.is_some()));
    assert!(seen.lock().unwrap().text().contains("30 100"));
}

#[test]
fn a_terminal_stops_reading_while_its_output_is_not_drawn() {
    let terminals = Terminals::default();
    let (id, seen) = start(&terminals, "yes 'a line of output that repeats'");
    // Nothing is acknowledged, so reading stops at the high mark.
    assert!(wait_for(&seen, SOON, |seen| seen.data.len() > HIGH_WATER));
    std::thread::sleep(Duration::from_millis(300));
    let held_at = seen.lock().unwrap().data.len();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(seen.lock().unwrap().data.len(), held_at);
    // One read can end above the mark, and no more than one.
    assert!(held_at <= HIGH_WATER + 4096, "{held_at}");
    // Not enough is acknowledged to read again.
    terminals.ack(id, held_at - LOW_WATER);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(seen.lock().unwrap().data.len(), held_at);
    // Now it is.
    terminals.ack(id, 1);
    assert!(wait_for(&seen, SOON, |seen| seen.data.len() > held_at));
    // A terminal that is closed while its program prints ends.
    terminals.close(id);
    assert!(wait_for(&seen, SOON, |seen| seen.exit.is_some()));
    assert_eq!(terminals.count(), 0);
}

#[test]
fn closing_a_terminal_ends_a_program_that_waits() {
    let terminals = Terminals::default();
    let (id, seen) = start(&terminals, "sleep 1000");
    std::thread::sleep(Duration::from_millis(200));
    let start = Instant::now();
    terminals.close(id);
    assert!(wait_for(&seen, SOON, |seen| seen.exit.is_some()));
    assert!(start.elapsed() < Duration::from_secs(2));
    // A write to a terminal that has ended is not an error.
    terminals.write(id, b"x").unwrap();
    terminals.resize(id, 10, 10).unwrap();
}

#[test]
fn a_shell_that_left_a_program_running_still_ends() {
    let terminals = Terminals::default();
    // The program in the background keeps the pseudo terminal open, so
    // reading does not end by itself.
    let (_, seen) = start(&terminals, "sleep 30 & echo started; exit 0");
    let start = Instant::now();
    assert!(wait_for(&seen, SOON, |seen| seen.exit.is_some()));
    assert!(start.elapsed() < Duration::from_secs(3));
    let seen = seen.lock().unwrap();
    assert!(seen.text().contains("started"));
    assert_eq!(seen.exit, Some(Some(0)));
}

#[test]
fn a_folder_that_does_not_exist_is_an_error() {
    let terminals = Terminals::default();
    let result = terminals.open(
        Launch {
            shell: Shell {
                program: "/bin/sh".into(),
                args: vec![],
            },
            cwd: "/no/such/folder/for/a/terminal".into(),
            env: BTreeMap::new(),
            cols: 80,
            rows: 24,
        },
        Box::new(|_| {}),
    );
    assert_eq!(result.unwrap_err().code, "terminal_failed");
    assert_eq!(terminals.count(), 0);
}

#[test]
fn a_program_that_does_not_exist_is_an_error() {
    let terminals = Terminals::default();
    let result = terminals.open(
        Launch {
            shell: Shell {
                program: "/no/such/shell".into(),
                args: vec![],
            },
            cwd: std::env::temp_dir(),
            env: BTreeMap::new(),
            cols: 80,
            rows: 24,
        },
        Box::new(|_| {}),
    );
    assert_eq!(result.unwrap_err().code, "terminal_failed");
    assert_eq!(terminals.count(), 0);
}

#[test]
fn several_terminals_run_side_by_side() {
    let terminals = Terminals::default();
    let all: Vec<_> = (0..4)
        .map(|n| start(&terminals, &format!("read x; echo number {n}")))
        .collect();
    assert_eq!(terminals.count(), 4);
    for (id, _) in &all {
        terminals.write(*id, b"\n").unwrap();
    }
    for (n, (_, seen)) in all.iter().enumerate() {
        assert!(wait_for(seen, SOON, |seen| seen.exit.is_some()));
        assert!(seen.lock().unwrap().text().contains(&format!("number {n}")));
    }
}

#[test]
fn a_flood_of_output_is_given_in_batches() {
    let Some(seconds) = std::env::var("CODJIVA_TERMINAL_FLOOD")
        .ok()
        .and_then(|text| text.parse::<u64>().ok())
    else {
        return;
    };
    let terminals = Arc::new(Terminals::default());
    let (id, seen) = start(&terminals, "yes 'a line of output that repeats'");
    // An interface that draws at once: everything is acknowledged as soon
    // as it was given.
    let start = Instant::now();
    let mut drawn = 0;
    let mut most_waiting = 0;
    while start.elapsed() < Duration::from_secs(seconds) {
        let total = seen.lock().unwrap().data.len();
        most_waiting = most_waiting.max(total - drawn);
        terminals.ack(id, total - drawn);
        drawn = total;
        std::thread::sleep(Duration::from_millis(1));
    }
    let (bytes, pieces) = {
        let seen = seen.lock().unwrap();
        (seen.data.len(), seen.pieces)
    };
    let time = start.elapsed().as_secs_f64();
    println!(
        "{:.1} MB in {time:.1} s ({:.1} MB/s), {pieces} pieces ({:.0} per second, \
         {:.0} bytes each), at most {most_waiting} bytes not drawn",
        bytes as f64 / 1e6,
        bytes as f64 / 1e6 / time,
        pieces as f64 / time,
        bytes as f64 / pieces as f64,
    );
    // No more pieces than one per BATCH_WAIT.
    assert!(pieces as f64 <= time / BATCH_WAIT.as_secs_f64() + 1.0);
    // The answer to an interrupt is not held up by the flood. The
    // interface goes on drawing until the end of the shell arrives.
    let asked = Instant::now();
    terminals.write(id, b"\x03").unwrap();
    while seen.lock().unwrap().exit.is_none() && asked.elapsed() < SOON {
        let total = seen.lock().unwrap().data.len();
        terminals.ack(id, total - drawn);
        drawn = total;
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(seen.lock().unwrap().exit.is_some());
    println!(
        "ended {:.0} ms after Ctrl+C",
        asked.elapsed().as_secs_f64() * 1e3
    );
}
