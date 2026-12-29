//! Reads and writes the frames of a connection, on threads of its own.
//!
//! The caller never waits for the network. [`Connection::send`] puts a
//! message into a queue and returns. Messages that arrive are given to the
//! function `on_message`.
//!
//! Each connection has two threads.
//!   - One reads. It takes bytes from `ssh` as soon as they arrive and never
//!     waits for anything else. If it waited, `ssh` would stop reading from
//!     the network, and every command, every terminal and the messages with
//!     which `ssh` checks that the other side is still there would stand
//!     still together.
//!   - One writes. It waits until something can be sent and writes it. A slow
//!     network makes only this thread wait.
//!
//! A large message is packed before it is sent. The text of a log becomes
//! about a tenth of its size, which matters more than the time the packing
//! takes on every network but the fastest. Each message starts with a byte that
//! says whether it is packed.
//!
//! When the connection breaks, both threads end and `on_broken` is called.
//! The messages stay in the queue. The caller makes a new connection and
//! gives it to [`Connection::attach`], and nothing is lost (see `link`).

use crate::frame::{Decoder, Frame, Kind};
use crate::link::Link;
use crate::queue::{Incoming, Outgoing};
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use std::io::{Read, Write};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

/// How much is read from `ssh` at once.
const READ_BYTES: usize = 64 * 1024;

/// How many bytes are given to `ssh` in one write. Many small frames are
/// written together, and a key that is pressed meanwhile waits for at most
/// this much.
const WRITE_BYTES: usize = 64 * 1024;

/// A message of this size and more is packed. A smaller one is on its way in
/// one piece, and packing it saves nothing the user could notice.
const PACK_FROM: usize = 16 * 1024;

/// The first byte of a message that is not packed, and of one that is.
const PLAIN: u8 = 0;
const PACKED: u8 = 1;

/// The bytes of `message` as they are sent. The fastest level is used: the
/// better ones make a text only a little smaller and take several times as
/// long.
fn pack(message: &[u8]) -> Vec<u8> {
    if message.len() >= PACK_FROM {
        let mut packer = DeflateEncoder::new(vec![PACKED], Compression::fast());
        let packed = packer.write_all(message).and_then(|()| packer.finish());
        // A picture is packed already and can become larger.
        if let Some(packed) = packed.ok().filter(|p| p.len() < message.len()) {
            return packed;
        }
    }
    let mut plain = Vec::with_capacity(message.len() + 1);
    plain.push(PLAIN);
    plain.extend_from_slice(message);
    plain
}

/// The message whose sent bytes are `sent`, or `None` when they are damaged.
fn unpack(mut sent: Vec<u8>) -> Option<Vec<u8>> {
    match *sent.first()? {
        PLAIN => {
            sent.remove(0);
            Some(sent)
        }
        PACKED => {
            let mut message = Vec::new();
            DeflateDecoder::new(&sent[1..])
                .read_to_end(&mut message)
                .ok()?;
            Some(message)
        }
        _ => None,
    }
}

/// Why a connection ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Broken {
    /// The bytes ended or could not be read or written. A new connection can
    /// go on where this one ended.
    Lost(String),
    /// The two sides cannot go on with their messages, for example because
    /// the program on the remote machine was started again. A new
    /// [`Connection`] has to be made.
    Hopeless(String),
}

/// What a [`Connection`] calls. Both functions are called on the thread that
/// reads, so they must return at once. They put what they get into a queue
/// or start a thread.
pub trait Handler: Send + Sync + 'static {
    /// The message `message` of the stream `stream` has arrived.
    fn on_message(&self, stream: u64, message: Vec<u8>);
    /// The other side has greeted, and messages are sent from now on.
    /// `hello` is what the other side gave to [`Connection::attach`].
    fn on_open(&self, hello: Vec<u8>);
    /// The connection ended.
    fn on_broken(&self, why: Broken);
}

#[derive(Default)]
struct State {
    link: Link,
    queue: Outgoing,
    incoming: Incoming,
    /// Frames that go before everything in `queue`: the hello, and the
    /// frames that are sent again on a new connection.
    first: Vec<Frame>,
    /// True when frames have arrived that were not confirmed yet.
    ack_due: bool,
    /// Counts the connections. The threads of an older connection end when
    /// they see a greater number than their own.
    current: u64,
    /// False while there is no connection.
    connected: bool,
}

pub struct Connection {
    state: Mutex<State>,
    /// Wakes the thread that writes.
    wake: Condvar,
    handler: Arc<dyn Handler>,
}

impl Connection {
    pub fn new(handler: Arc<dyn Handler>) -> Arc<Connection> {
        Arc::new(Connection {
            state: Mutex::default(),
            wake: Condvar::new(),
            handler,
        })
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .expect("the connection lock is not poisoned")
    }

    /// Queues a message of a stream that is not urgent (see
    /// [`Outgoing::push`]).
    pub fn send(&self, stream: u64, message: Vec<u8>) {
        // The packing takes a moment, so it is done without the lock.
        let packed = pack(&message);
        self.state().queue.push(stream, packed);
        self.wake.notify_all();
    }

    /// Queues a message that the user looks at (see
    /// [`Outgoing::push_newest`]).
    pub fn send_newest(&self, stream: u64, message: Vec<u8>) {
        let packed = pack(&message);
        self.state().queue.push_newest(stream, packed);
        self.wake.notify_all();
    }

    /// Queues a message of an urgent stream (see
    /// [`Outgoing::push_urgent`]).
    pub fn send_urgent(&self, stream: u64, message: Vec<u8>) {
        let packed = pack(&message);
        self.state().queue.push_urgent(stream, packed);
        self.wake.notify_all();
    }

    /// Takes what waits in the stream `stream` out of the queue (see
    /// [`Outgoing::drop_stream`]).
    pub fn drop_stream(&self, stream: u64) {
        let mut state = self.state();
        let State {
            queue, link, first, ..
        } = &mut *state;
        first.extend(queue.drop_stream(stream, link));
        drop(state);
        self.wake.notify_all();
    }

    /// Uses `reader` and `writer` as the connection from now on, in place of
    /// an earlier one. `hello` is given to the `on_open` of the other side.
    pub fn attach(
        self: &Arc<Self>,
        reader: impl Read + Send + 'static,
        writer: impl Write + Send + 'static,
        hello: Vec<u8>,
    ) {
        let mut state = self.state();
        state.current += 1;
        state.connected = true;
        state.ack_due = false;
        state.link.broke();
        state.first = vec![state.link.hello(hello)];
        let mine = state.current;
        drop(state);
        self.wake.notify_all();
        let this = Arc::clone(self);
        std::thread::Builder::new()
            .name("remote-read".to_string())
            .spawn(move || this.read_all(mine, reader))
            .expect("a thread can be started");
        let this = Arc::clone(self);
        std::thread::Builder::new()
            .name("remote-write".to_string())
            .spawn(move || this.write_all(mine, writer))
            .expect("a thread can be started");
    }

    /// Ends the connection `mine`, unless it has ended already.
    fn end(&self, mine: u64, why: Broken) {
        let mut state = self.state();
        if state.current != mine || !state.connected {
            return;
        }
        state.connected = false;
        state.link.broke();
        drop(state);
        self.wake.notify_all();
        self.handler.on_broken(why);
    }

    fn read_all(&self, mine: u64, mut reader: impl Read) {
        let mut decoder = Decoder::default();
        let mut buffer = vec![0; READ_BYTES];
        loop {
            let count = match reader.read(&mut buffer) {
                Ok(0) => {
                    let why = "the connection was closed".to_string();
                    return self.end(mine, Broken::Lost(why));
                }
                Ok(count) => count,
                Err(error)
                    if error.kind() == std::io::ErrorKind::Interrupted =>
                {
                    continue
                }
                Err(error) => {
                    return self.end(mine, Broken::Lost(error.to_string()))
                }
            };
            decoder.feed(&buffer[..count]);
            loop {
                let frame = match decoder.next_frame() {
                    Ok(Some(frame)) => frame,
                    Ok(None) => break,
                    Err(error) => {
                        let why = error.to_string();
                        return self.end(mine, Broken::Lost(why));
                    }
                };
                match self.take(mine, frame) {
                    Ok(true) => {}
                    Ok(false) => return,
                    Err(why) => return self.end(mine, Broken::Hopeless(why)),
                }
            }
            self.wake.notify_all();
        }
    }

    /// Handles a frame that arrived. Returns false when a newer connection
    /// has taken the place of the connection `mine`.
    fn take(&self, mine: u64, frame: Frame) -> Result<bool, String> {
        let mut state = self.state();
        if state.current != mine {
            return Ok(false);
        }
        match frame.kind {
            Kind::Hello => {
                let again = state
                    .link
                    .resume(frame.number)
                    .map_err(|error| error.to_string())?;
                state.first.extend(again);
                drop(state);
                self.handler.on_open(frame.payload);
            }
            Kind::Ack => state.link.confirmed(frame.number),
            Kind::Piece | Kind::LastPiece | Kind::Dropped => {
                let is_new = state
                    .link
                    .arrived(frame.number)
                    .map_err(|error| error.to_string())?;
                state.ack_due = true;
                if !is_new {
                    return Ok(true);
                }
                let stream = frame.stream;
                let message = state.incoming.take(frame);
                drop(state);
                if let Some(sent) = message {
                    let message = unpack(sent)
                        .ok_or("a message arrived damaged".to_string())?;
                    self.handler.on_message(stream, message);
                }
            }
        }
        Ok(true)
    }

    fn write_all(&self, mine: u64, mut writer: impl Write) {
        while let Some(bytes) = self.next_bytes(mine) {
            let written = bytes.and_then(|bytes| {
                writer
                    .write_all(&bytes)
                    .and_then(|()| writer.flush())
                    .map_err(|error| error.to_string())
            });
            if let Err(why) = written {
                return self.end(mine, Broken::Lost(why));
            }
        }
    }

    /// Waits until something can be sent on the connection `mine`, and
    /// returns its bytes. Returns `None` when the connection has ended.
    fn next_bytes(&self, mine: u64) -> Option<Result<Vec<u8>, String>> {
        let mut state = self.state();
        loop {
            if state.current != mine || !state.connected {
                return None;
            }
            let mut frames = std::mem::take(&mut state.first);
            if state.ack_due {
                state.ack_due = false;
                frames.push(state.link.ack());
            }
            let mut size: usize =
                frames.iter().map(|frame| frame.payload.len()).sum();
            while size < WRITE_BYTES {
                let State { queue, link, .. } = &mut *state;
                let Some(frame) = queue.next_frame(link) else {
                    break;
                };
                size += frame.payload.len();
                frames.push(frame);
            }
            if !frames.is_empty() {
                drop(state);
                let mut bytes = Vec::new();
                for frame in frames {
                    match frame.encode() {
                        Ok(encoded) => bytes.extend(encoded),
                        Err(error) => return Some(Err(error.to_string())),
                    }
                }
                return Some(Ok(bytes));
            }
            state = self
                .wake
                .wait(state)
                .expect("the connection lock is not poisoned");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_large_text_is_packed_and_every_message_comes_back() {
        let line = "2026-12-28T10:00:00.000Z INFO order 17 placed, took 9 ms\n";
        let text = line.repeat(40_000).into_bytes();
        assert!(pack(&text).len() < text.len() / 10);
        // Bytes that cannot be made smaller are sent as they are.
        let mut number = 1u32;
        let noise: Vec<u8> = (0..100_000)
            .map(|_| {
                number = number.wrapping_mul(1_664_525).wrapping_add(1);
                (number >> 24) as u8
            })
            .collect();
        assert_eq!(pack(&noise).len(), noise.len() + 1);
        for message in [text, noise, b"key".to_vec(), Vec::new()] {
            assert!(unpack(pack(&message)) == Some(message));
        }
        assert_eq!(unpack(Vec::new()), None);
        assert_eq!(unpack(vec![9, 1]), None);
    }
}
