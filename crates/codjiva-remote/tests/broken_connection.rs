//! Two sides send messages to each other over connections that break at
//! random places, also in the middle of a frame. Every message has to arrive
//! exactly once, and the messages of one stream in order.

use codjiva_remote::frame::{Decoder, Frame, Kind};
use codjiva_remote::link::Link;
use codjiva_remote::queue::{Incoming, Outgoing, PIECE_BYTES};
use std::collections::BTreeMap;

/// Random numbers that are the same in every run (xorshift).
struct Random(u64);

impl Random {
    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % limit as u64) as usize
    }
}

/// Messages by the stream they belong to.
type Messages = BTreeMap<u64, Vec<Vec<u8>>>;

/// The streams 1 to 3 are urgent, and the streams 4 to 6 are not.
const URGENT_STREAMS: u64 = 3;

#[derive(Default)]
struct Side {
    link: Link,
    queue: Outgoing,
    incoming: Incoming,
    decoder: Decoder,
    /// The bytes this side has written to the connection and the other side
    /// has not read.
    wire: Vec<u8>,
    said: Messages,
    heard: Messages,
}

impl Side {
    fn write(&mut self, frame: Frame) {
        self.wire.extend(frame.encode().unwrap());
    }

    fn send_what_can_be_sent(&mut self) {
        while let Some(frame) = self.queue.next_frame(&mut self.link) {
            self.write(frame);
        }
    }

    fn say(&mut self, stream: u64, message: Vec<u8>) {
        self.said.entry(stream).or_default().push(message.clone());
        if stream <= URGENT_STREAMS {
            self.queue.push_urgent(stream, message);
        } else {
            self.queue.push(stream, message);
        }
        self.send_what_can_be_sent();
    }

    /// Reads `bytes`, which the other side wrote.
    fn read(&mut self, bytes: &[u8]) {
        self.decoder.feed(bytes);
        while let Some(frame) = self.decoder.next_frame().unwrap() {
            match frame.kind {
                Kind::Hello => {
                    for again in self.link.resume(frame.number).unwrap() {
                        self.write(again);
                    }
                }
                Kind::Ack => self.link.confirmed(frame.number),
                Kind::Piece | Kind::LastPiece | Kind::Dropped => {
                    if self.link.arrived(frame.number).unwrap() {
                        let stream = frame.stream;
                        if let Some(message) = self.incoming.take(frame) {
                            self.heard.entry(stream).or_default().push(message);
                        }
                    }
                    let ack = self.link.ack();
                    self.write(ack);
                }
            }
        }
        self.send_what_can_be_sent();
    }

    /// The connection broke and a new one was made. What was on the old one
    /// is lost.
    fn reconnect(&mut self) {
        self.link.broke();
        self.wire.clear();
        self.decoder = Decoder::default();
        let hello = self.link.hello(Vec::new());
        self.write(hello);
    }
}

/// Carries up to `count` of the bytes `from` has written over to `to`.
fn carry(from: &mut Side, to: &mut Side, count: usize) {
    let count = count.min(from.wire.len());
    let bytes: Vec<u8> = from.wire.drain(..count).collect();
    to.read(&bytes);
}

/// A message of a random size. Most are small, and some have several pieces.
fn message(random: &mut Random, step: u32) -> Vec<u8> {
    let mut size = random.below(300);
    if random.below(4) == 0 {
        size = random.below(5 * PIECE_BYTES);
    }
    vec![step as u8; size]
}

#[test]
fn every_message_arrives_once_and_in_order() {
    for seed in 1..=100u64 {
        let mut random = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut app = Side::default();
        let mut remote = Side::default();
        app.reconnect();
        remote.reconnect();
        for step in 0..500u32 {
            let stream = 1 + random.below(6) as u64;
            match random.below(20) {
                0 => {
                    app.reconnect();
                    remote.reconnect();
                }
                1..=4 => app.say(stream, message(&mut random, step)),
                5..=8 => remote.say(stream, message(&mut random, step)),
                9..=14 => {
                    carry(&mut app, &mut remote, random.below(2 * PIECE_BYTES))
                }
                _ => {
                    carry(&mut remote, &mut app, random.below(2 * PIECE_BYTES))
                }
            }
        }
        while !app.wire.is_empty() || !remote.wire.is_empty() {
            carry(&mut app, &mut remote, usize::MAX);
            carry(&mut remote, &mut app, usize::MAX);
        }
        assert!(remote.heard == app.said, "seed {seed}");
        assert!(app.heard == remote.said, "seed {seed}");
        assert_eq!(app.link.unconfirmed_bytes(), 0, "seed {seed}");
        assert_eq!(remote.link.unconfirmed_bytes(), 0, "seed {seed}");
    }
}
