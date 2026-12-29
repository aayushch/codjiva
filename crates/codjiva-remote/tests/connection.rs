//! Two [`Connection`]s talk over real sockets, which are cut while messages
//! are on the way. The sockets are ones that Windows does not have.

#![cfg(unix)]

use codjiva_remote::connection::{Broken, Connection, Handler};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const LONG: Duration = Duration::from_secs(20);

#[derive(Debug, PartialEq)]
enum Seen {
    Message(u64, usize),
    Open(Vec<u8>),
    Broken,
    Hopeless,
}

struct Tell(Mutex<Sender<Seen>>);

impl Tell {
    fn tell(&self, seen: Seen) {
        let _ = self.0.lock().unwrap().send(seen);
    }
}

impl Handler for Tell {
    fn on_message(&self, stream: u64, message: Vec<u8>) {
        self.tell(Seen::Message(stream, message.len()));
    }
    fn on_open(&self, hello: Vec<u8>) {
        self.tell(Seen::Open(hello));
    }
    fn on_broken(&self, why: Broken) {
        self.tell(match why {
            Broken::Lost(_) => Seen::Broken,
            Broken::Hopeless(_) => Seen::Hopeless,
        });
    }
}

fn side() -> (Arc<Connection>, Receiver<Seen>) {
    let (tell, seen) = channel();
    (Connection::new(Arc::new(Tell(Mutex::new(tell)))), seen)
}

/// Connects the two sides with a new pair of sockets, and returns one of
/// them, with which the test cuts the connection.
fn join(app: &Arc<Connection>, remote: &Arc<Connection>) -> UnixStream {
    let (a, b) = UnixStream::pair().unwrap();
    let knife = a.try_clone().unwrap();
    app.attach(a.try_clone().unwrap(), a, b"app".to_vec());
    remote.attach(b.try_clone().unwrap(), b, b"remote".to_vec());
    knife
}

#[test]
fn messages_arrive_although_the_connection_is_cut_again_and_again() {
    let (app, app_seen) = side();
    let (remote, _remote_seen) = side();
    let count = 40;
    for stream in 1..=count {
        remote.send(stream, vec![1; 1024 * 1024]);
    }
    let mut arrived = Vec::new();
    let mut knife = join(&app, &remote);
    while arrived.len() < count as usize {
        match app_seen.recv_timeout(LONG).unwrap() {
            Seen::Message(stream, size) => {
                assert_eq!(size, 1024 * 1024);
                arrived.push(stream);
                if arrived.len() % 7 == 0 {
                    knife.shutdown(Shutdown::Both).unwrap();
                }
            }
            Seen::Broken => knife = join(&app, &remote),
            Seen::Open(hello) => assert_eq!(hello, b"remote"),
            Seen::Hopeless => panic!("the sides could not go on"),
        }
    }
    arrived.sort_unstable();
    assert_eq!(arrived, (1..=count).collect::<Vec<_>>());
}

#[test]
fn sending_never_waits_although_nobody_reads() {
    let (remote, _seen) = side();
    let (mine, _other) = UnixStream::pair().unwrap();
    remote.attach(mine.try_clone().unwrap(), mine, Vec::new());
    let began = std::time::Instant::now();
    for stream in 1..=200 {
        remote.send(stream, vec![0; 1024 * 1024]);
    }
    assert!(began.elapsed() < Duration::from_secs(5));
}

#[test]
fn a_remote_program_that_was_started_again_is_noticed() {
    let (app, app_seen) = side();
    let (first, _first_seen) = side();
    first.send(1, b"a".to_vec());
    let knife = join(&app, &first);
    while app_seen.recv_timeout(LONG).unwrap() != Seen::Message(1, 1) {}
    knife.shutdown(Shutdown::Both).unwrap();
    while app_seen.recv_timeout(LONG).unwrap() != Seen::Broken {}
    let (second, second_seen) = side();
    let _knife = join(&app, &second);
    while second_seen.recv_timeout(LONG).unwrap() != Seen::Hopeless {}
}
