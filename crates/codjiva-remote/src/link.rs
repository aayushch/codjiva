//! Frames that survive a broken connection.
//!
//! Each side numbers the frames that carry its messages, starting with 1,
//! and keeps every one until the other side has said that it arrived. When a
//! connection breaks, some frames were sent and never arrived, and neither
//! side knows which. On the next connection each side therefore says the
//! number of the last frame it received ([`Kind::Hello`]), and the other side
//! sends every later frame again.
//!
//! So a message is handled exactly once. A command such as "delete this
//! file" is not lost when the connection breaks, and it does not run twice
//! either.
//!
//! On a new connection a side sends no numbered frame before it has the
//! hello of the other side. A new frame that is sent before the old ones are
//! sent again would arrive with a number that is too high.
//! [`Link::is_open`] says whether the hello has arrived.
//!
//! The frames of one [`Link`] belong together from the first connection to
//! the last. When the Codjiva program on the remote machine was started
//! again, it has none of the earlier frames, and both sides start with a new
//! `Link`.

use crate::frame::{Frame, Kind};
use std::collections::VecDeque;

/// Why two sides cannot go on with their messages. The connection has to be
/// given up, and both sides have to start with a new [`Link`].
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LinkError {
    /// The other side asks for the frames after `from`, and this side does not
    /// have all of them, or has not sent that many.
    #[error("the frames after number {from} cannot be sent again")]
    CannotResume { from: u64 },
    /// A frame arrived although the one before it did not.
    #[error("frame {expected} is missing, and {got} arrived")]
    Missing { expected: u64, got: u64 },
}

#[derive(Default)]
pub struct Link {
    /// True while there is a connection on which the hello of the other side
    /// has arrived.
    open: bool,
    /// The number of the last numbered frame this side has sent.
    sent: u64,
    /// The frames the other side has not confirmed, the oldest first.
    /// Their numbers follow each other, and the last one is `sent`.
    unconfirmed: VecDeque<Frame>,
    /// How many bytes of payload `unconfirmed` holds.
    unconfirmed_bytes: usize,
    /// The number of the last numbered frame that arrived.
    received: u64,
}

impl Link {
    /// True when numbered frames can be sent: there is a connection, and the
    /// hello of the other side has arrived on it.
    pub fn is_open(&self) -> bool {
        self.open
    }

    /// The connection broke. No numbered frame is sent until
    /// [`Link::resume`] was called for the next one.
    pub fn broke(&mut self) {
        self.open = false;
    }

    /// Gives a frame its number, keeps it, and returns it. The caller sends
    /// it at once. It is called only while the link is open.
    pub(crate) fn number(
        &mut self,
        kind: Kind,
        stream: u64,
        payload: Vec<u8>,
    ) -> Frame {
        debug_assert!(self.open, "a frame is sent only on an open link");
        self.sent += 1;
        self.unconfirmed_bytes += payload.len();
        let frame = Frame::new(kind, self.sent, stream, payload);
        self.unconfirmed.push_back(frame.clone());
        frame
    }

    /// How many bytes of payload were sent and are not confirmed. They are
    /// somewhere on the way: in a buffer of `ssh`, in the network or in the
    /// other program.
    pub fn unconfirmed_bytes(&self) -> usize {
        self.unconfirmed_bytes
    }

    /// The first frame to send on a new connection. `payload` is for
    /// the program on the other side.
    pub fn hello(&self, payload: Vec<u8>) -> Frame {
        Frame::new(Kind::Hello, self.received, 0, payload)
    }

    /// The frame that confirms every numbered frame that arrived so far.
    pub fn ack(&self) -> Frame {
        Frame::new(Kind::Ack, self.received, 0, Vec::new())
    }

    /// The other side has every frame up to `number`. They are not kept any
    /// longer.
    pub fn confirmed(&mut self, number: u64) {
        while let Some(first) = self.unconfirmed.front() {
            if first.number > number {
                break;
            }
            self.unconfirmed_bytes -= first.payload.len();
            self.unconfirmed.pop_front();
        }
    }

    /// A new connection was made, and the other side said in its hello that
    /// `received` is the last frame it has. Returns the frames to send again,
    /// in order. The link is open after that.
    pub fn resume(&mut self, received: u64) -> Result<Vec<Frame>, LinkError> {
        let first_kept = self.sent - self.unconfirmed.len() as u64 + 1;
        let was_never_sent = received > self.sent;
        let is_gone = received + 1 < first_kept;
        if was_never_sent || is_gone {
            return Err(LinkError::CannotResume { from: received });
        }
        self.confirmed(received);
        self.open = true;
        Ok(self.unconfirmed.iter().cloned().collect())
    }

    /// Says whether the frame with the number `number`, which has just
    /// arrived, has to be handled. The answer is false for a frame that
    /// arrived before and was sent again.
    pub fn arrived(&mut self, number: u64) -> Result<bool, LinkError> {
        if number <= self.received {
            return Ok(false);
        }
        let expected = self.received + 1;
        if number != expected {
            return Err(LinkError::Missing {
                expected,
                got: number,
            });
        }
        self.received = number;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A link with a first connection.
    fn open() -> Link {
        let mut link = Link::default();
        assert_eq!(link.resume(0), Ok(Vec::new()));
        link
    }

    fn text(link: &mut Link, text: &str) -> Frame {
        link.number(Kind::LastPiece, 1, text.as_bytes().to_vec())
    }

    #[test]
    fn a_frame_is_kept_until_it_is_confirmed() {
        let mut link = open();
        text(&mut link, "one");
        text(&mut link, "three");
        assert_eq!(link.unconfirmed_bytes(), 8);
        link.confirmed(1);
        assert_eq!(link.unconfirmed_bytes(), 5);
        link.confirmed(2);
        assert_eq!(link.unconfirmed_bytes(), 0);
    }

    #[test]
    fn a_new_connection_gets_what_the_other_side_does_not_have() {
        let mut link = open();
        text(&mut link, "a");
        let b = text(&mut link, "b");
        let c = text(&mut link, "c");
        link.broke();
        assert!(!link.is_open());
        assert_eq!(link.resume(1), Ok(vec![b, c]));
        assert!(link.is_open());
    }

    #[test]
    fn a_frame_that_arrives_twice_is_handled_once() {
        let mut link = Link::default();
        assert_eq!(link.arrived(1), Ok(true));
        assert_eq!(link.arrived(1), Ok(false));
        assert_eq!(link.arrived(2), Ok(true));
    }

    #[test]
    fn a_missing_frame_is_noticed() {
        let mut link = Link::default();
        assert_eq!(
            link.arrived(2),
            Err(LinkError::Missing {
                expected: 1,
                got: 2
            })
        );
    }

    #[test]
    fn a_side_that_was_started_again_cannot_resume() {
        // The other side has 5 frames of a program that is gone.
        let mut fresh = Link::default();
        assert_eq!(fresh.resume(5), Err(LinkError::CannotResume { from: 5 }));
        // The other side was started again and has none of the frames,
        // and the first of them is no longer kept.
        let mut old = open();
        text(&mut old, "a");
        text(&mut old, "b");
        old.confirmed(1);
        assert_eq!(old.resume(0), Err(LinkError::CannotResume { from: 0 }));
    }
}
