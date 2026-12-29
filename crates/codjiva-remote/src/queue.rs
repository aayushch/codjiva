//! What is sent next.
//!
//! Everything between the app and the remote machine goes over one
//! connection, one byte after the other. A chunk of a large log is 2 MB, and
//! on a slow network it needs a second or more. Without the rules below, a
//! key pressed in a terminal would wait until that chunk has been sent.
//!
//! A message belongs to a stream. The answer to a command is a stream of its
//! own, and so is the output of one terminal. The messages of one stream
//! arrive in the order they were sent. Messages of different streams can
//! arrive in another order.
//!
//!   - A message is cut into pieces of at most [`PIECE_BYTES`].
//!   - An urgent stream goes first. Its pieces are sent before the pieces of
//!     every other stream.
//!   - The other streams take turns, one piece each. An exception is what the
//!     user looks at, such as the chunks of a large file: there the stream
//!     that was added last is sent to its end first. While the user scrolls
//!     through a file, the chunk on screen then does not wait for the chunks
//!     that were on screen before.
//!   - The pieces of the other streams are sent only while less than
//!     [`WINDOW_BYTES`] are on the way. What was given to `ssh` cannot be
//!     overtaken any more, so an urgent message waits for at most that much.
//!
//! The rest of a message that nobody waits for any more is taken out of the
//! queue with [`Outgoing::drop_stream`].

use crate::frame::{Frame, Kind};
use crate::link::Link;
use std::collections::{HashMap, VecDeque};

/// The size of a piece. It is small, so that streams take turns often, and
/// large enough that the head of a frame does not matter.
pub const PIECE_BYTES: usize = 32 * 1024;

/// How many bytes may be on the way before the streams that are not urgent
/// have to wait for the other side to confirm some.
///
/// A smaller value makes urgent messages faster on a slow network. A larger
/// value makes large messages faster on a network with a long delay: a
/// connection carries at most this many bytes in the time a message needs to
/// the other side and back.
///
/// The value was measured over `ssh` while chunks of 2 MB were sent, with
/// 50 Mbit/s and 40 ms to the other side and back. With 256 KiB an urgent
/// message took 45 ms, against 43 ms on an idle connection, and the chunks
/// had 88 % of the speed they have without this limit. With 512 KiB an
/// urgent message took 85 ms, and without a limit 360 ms.
pub const WINDOW_BYTES: usize = 256 * 1024;

/// The messages of one stream that wait to be sent.
struct Stream {
    id: u64,
    messages: VecDeque<Vec<u8>>,
    /// How many bytes of the first message were sent already.
    at: usize,
    /// True for a stream that is sent to its end before the others get a turn
    /// (see [`Outgoing::push_newest`]).
    newest_first: bool,
}

impl Stream {
    fn new(id: u64, message: Vec<u8>) -> Stream {
        Stream {
            id,
            messages: VecDeque::from([message]),
            at: 0,
            newest_first: false,
        }
    }

    /// Takes the next piece of the first message. Returns `None` when the
    /// stream has no message.
    fn piece(&mut self) -> Option<(Kind, Vec<u8>)> {
        let message = self.messages.front()?;
        let end = message.len().min(self.at + PIECE_BYTES);
        let bytes = message[self.at..end].to_vec();
        if end < message.len() {
            self.at = end;
            return Some((Kind::Piece, bytes));
        }
        self.messages.pop_front();
        self.at = 0;
        Some((Kind::LastPiece, bytes))
    }
}

/// The streams of one side that have something to send.
#[derive(Default)]
pub struct Outgoing {
    urgent: VecDeque<Stream>,
    /// The streams that are not urgent, in the order of their turns.
    turns: VecDeque<Stream>,
}

/// Adds `message` to the stream `id` of `streams`.
fn add(streams: &mut VecDeque<Stream>, id: u64, message: Vec<u8>) {
    match streams.iter_mut().find(|stream| stream.id == id) {
        Some(stream) => stream.messages.push_back(message),
        None => streams.push_back(Stream::new(id, message)),
    }
}

impl Outgoing {
    /// Adds a message to the stream `stream`. A stream is used either with
    /// this function or with [`Outgoing::push_urgent`], never with both.
    pub fn push(&mut self, stream: u64, message: Vec<u8>) {
        add(&mut self.turns, stream, message);
    }

    /// Adds a message to the urgent stream `stream`. It is for messages that
    /// are small and that the user waits for, such as a key pressed in a
    /// terminal, the answer for a hover card, or the end of a search.
    pub fn push_urgent(&mut self, stream: u64, message: Vec<u8>) {
        add(&mut self.urgent, stream, message);
    }

    /// Adds a message that the user looks at. It is sent before the messages
    /// that were added with this function earlier, and before the ones of
    /// [`Outgoing::push`]. The stream must have no other message.
    pub fn push_newest(&mut self, stream: u64, message: Vec<u8>) {
        let mut newest = Stream::new(stream, message);
        newest.newest_first = true;
        self.turns.push_front(newest);
    }

    /// The next frame to send, or `None` when nothing can be sent now. The
    /// caller asks again when a message was added, when the other side has
    /// confirmed frames, and when the link was opened.
    pub fn next_frame(&mut self, link: &mut Link) -> Option<Frame> {
        if !link.is_open() {
            return None;
        }
        if let Some(mut stream) = self.urgent.pop_front() {
            let (kind, bytes) = stream.piece()?;
            let id = stream.id;
            if !stream.messages.is_empty() {
                self.urgent.push_front(stream);
            }
            return Some(link.number(kind, id, bytes));
        }
        if link.unconfirmed_bytes() >= WINDOW_BYTES {
            return None;
        }
        let mut stream = self.turns.pop_front()?;
        let (kind, bytes) = stream.piece()?;
        let id = stream.id;
        let has_more = !stream.messages.is_empty();
        if has_more && stream.newest_first {
            self.turns.push_front(stream);
        } else if has_more {
            self.turns.push_back(stream);
        }
        Some(link.number(kind, id, bytes))
    }

    /// Takes everything out of the queue that waits in the stream `id`,
    /// which is not urgent. When a part of a message was sent already, the
    /// other side is told to throw that part away.
    pub fn drop_stream(&mut self, id: u64, link: &mut Link) -> Option<Frame> {
        let at = self.turns.iter().position(|stream| stream.id == id)?;
        let stream = self.turns.remove(at)?;
        if stream.at == 0 || !link.is_open() {
            return None;
        }
        Some(link.number(Kind::Dropped, id, Vec::new()))
    }
}

/// Puts the messages of the other side together from their pieces.
#[derive(Default)]
pub struct Incoming {
    parts: HashMap<u64, Vec<u8>>,
}

impl Incoming {
    /// Takes a numbered frame that has to be handled (see
    /// [`Link::arrived`]). Returns the message when the frame was its last
    /// piece.
    pub fn take(&mut self, frame: Frame) -> Option<Vec<u8>> {
        match frame.kind {
            Kind::Piece => {
                let part = self.parts.entry(frame.stream).or_default();
                part.extend_from_slice(&frame.payload);
                None
            }
            Kind::LastPiece => match self.parts.remove(&frame.stream) {
                Some(mut message) => {
                    message.extend_from_slice(&frame.payload);
                    Some(message)
                }
                None => Some(frame.payload),
            },
            Kind::Dropped => {
                self.parts.remove(&frame.stream);
                None
            }
            Kind::Hello | Kind::Ack => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open() -> Link {
        let mut link = Link::default();
        link.resume(0).unwrap();
        link
    }

    #[test]
    fn a_small_urgent_message_does_not_wait_for_a_large_one() {
        let mut link = open();
        let mut queue = Outgoing::default();
        queue.push(1, vec![7; 50 * 1024 * 1024]);
        // The other side confirms nothing, so the window fills up.
        let mut on_the_way = 0;
        while let Some(frame) = queue.next_frame(&mut link) {
            on_the_way += frame.payload.len();
        }
        assert_eq!(on_the_way, WINDOW_BYTES);
        queue.push_urgent(2, b"key".to_vec());
        let next = queue.next_frame(&mut link).unwrap();
        assert_eq!((next.stream, next.kind), (2, Kind::LastPiece));
    }

    #[test]
    fn large_messages_take_turns() {
        let mut link = open();
        let mut queue = Outgoing::default();
        queue.push(1, vec![0; 3 * PIECE_BYTES]);
        queue.push(2, vec![0; 2 * PIECE_BYTES]);
        let order: Vec<u64> =
            std::iter::from_fn(|| queue.next_frame(&mut link))
                .map(|frame| frame.stream)
                .collect();
        assert_eq!(order, vec![1, 2, 1, 2, 1]);
    }

    #[test]
    fn what_the_user_looks_at_now_overtakes_what_was_on_screen_before() {
        let mut link = open();
        let mut queue = Outgoing::default();
        queue.push(1, vec![0; 2 * PIECE_BYTES]);
        queue.push_newest(2, vec![0; 2 * PIECE_BYTES]);
        let mut order = vec![queue.next_frame(&mut link).unwrap().stream];
        queue.push_newest(3, vec![0; 2 * PIECE_BYTES]);
        order.extend(
            std::iter::from_fn(|| queue.next_frame(&mut link))
                .map(|frame| frame.stream),
        );
        assert_eq!(order, vec![2, 3, 3, 2, 1, 1]);
    }

    #[test]
    fn nothing_is_sent_while_the_link_is_not_open() {
        let mut link = Link::default();
        let mut queue = Outgoing::default();
        queue.push_urgent(1, b"key".to_vec());
        assert_eq!(queue.next_frame(&mut link), None);
        link.resume(0).unwrap();
        assert!(queue.next_frame(&mut link).is_some());
    }

    #[test]
    fn a_dropped_message_leaves_nothing_on_the_other_side() {
        let mut link = open();
        let mut queue = Outgoing::default();
        let mut incoming = Incoming::default();
        queue.push(1, vec![0; 3 * PIECE_BYTES]);
        let first = queue.next_frame(&mut link).unwrap();
        assert_eq!(incoming.take(first), None);
        let dropped = queue.drop_stream(1, &mut link).unwrap();
        assert_eq!(incoming.take(dropped), None);
        assert!(incoming.parts.is_empty());
        assert_eq!(queue.next_frame(&mut link), None);
    }

    #[test]
    fn an_empty_message_arrives() {
        let mut link = open();
        let mut queue = Outgoing::default();
        queue.push(1, Vec::new());
        let frame = queue.next_frame(&mut link).unwrap();
        assert_eq!(Incoming::default().take(frame), Some(Vec::new()));
    }
}
