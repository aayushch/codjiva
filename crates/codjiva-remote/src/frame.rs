//! Frames as bytes.
//!
//! A frame on the wire is a head of 21 bytes and then the payload:
//!
//!   - 1 byte: the [`Kind`] of the frame.
//!   - 8 bytes: a number, the most significant byte first. [`Kind`] says
//!     what the number means.
//!   - 8 bytes: the stream the frame belongs to (see `queue`), the most
//!     significant byte first. It is 0 for a frame that belongs to none.
//!   - 4 bytes: how many bytes of payload follow, the most significant byte
//!     first.

/// The size of the head of a frame, in bytes.
const HEAD: usize = 21;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// The first frame each side sends on a new connection. Its number is
    /// the number of the last numbered frame this side has received from
    /// the other side, or 0 when it has received none. The payload is for
    /// the programs that use the connection.
    Hello = 1,
    /// Says that every numbered frame up to the number of this frame has
    /// arrived. It has no payload.
    Ack = 2,
    /// A piece of a message, with more pieces of it to follow. It is a
    /// numbered frame: its number is one more than the number of the
    /// numbered frame before it (see `link`).
    Piece = 3,
    /// The last piece of a message. It is a numbered frame.
    LastPiece = 4,
    /// The rest of a message will not be sent, and the pieces of it that
    /// arrived are to be thrown away. It has no payload. It is a numbered
    /// frame.
    Dropped = 5,
}

impl Kind {
    fn of(byte: u8) -> Option<Kind> {
        match byte {
            1 => Some(Kind::Hello),
            2 => Some(Kind::Ack),
            3 => Some(Kind::Piece),
            4 => Some(Kind::LastPiece),
            5 => Some(Kind::Dropped),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub kind: Kind,
    pub number: u64,
    pub stream: u64,
    pub payload: Vec<u8>,
}

/// Why a frame could not be written or read.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum FrameError {
    /// The bytes are not a frame. This happens when something other than
    /// the Codjiva program writes to the connection.
    #[error("the connection carried something that is not a frame")]
    NotAFrame,
    /// The length of a payload is written in 4 bytes, so a payload of 4 GiB
    /// or more cannot be sent as one frame.
    #[error("the frame is too large to be sent: {0} bytes")]
    TooLarge(usize),
}

impl Frame {
    pub fn new(
        kind: Kind,
        number: u64,
        stream: u64,
        payload: Vec<u8>,
    ) -> Frame {
        Frame {
            kind,
            number,
            stream,
            payload,
        }
    }

    /// The bytes of the frame, as they are sent.
    pub fn encode(&self) -> Result<Vec<u8>, FrameError> {
        let length = u32::try_from(self.payload.len())
            .map_err(|_| FrameError::TooLarge(self.payload.len()))?;
        let mut bytes = Vec::with_capacity(HEAD + self.payload.len());
        bytes.push(self.kind as u8);
        bytes.extend_from_slice(&self.number.to_be_bytes());
        bytes.extend_from_slice(&self.stream.to_be_bytes());
        bytes.extend_from_slice(&length.to_be_bytes());
        bytes.extend_from_slice(&self.payload);
        Ok(bytes)
    }
}

/// Puts frames together from the bytes of a connection. A read of a
/// connection can end in the middle of a frame or hold several frames, so
/// the bytes are given to [`Decoder::feed`] as they arrive, and
/// [`Decoder::next_frame`] is called until it returns `None`.
///
/// Memory is used only for bytes that have arrived. A head that announces a
/// large payload does not reserve room for it.
#[derive(Default)]
pub struct Decoder {
    bytes: Vec<u8>,
    /// How many bytes at the start of `bytes` belong to frames that were
    /// already returned.
    used: usize,
}

impl Decoder {
    pub fn feed(&mut self, bytes: &[u8]) {
        // The bytes of returned frames are removed here and not after each
        // frame, so that many small frames in one read are not moved again
        // and again.
        self.bytes.drain(..self.used);
        self.used = 0;
        self.bytes.extend_from_slice(bytes);
    }

    /// The next frame that has arrived completely, or `None` when more
    /// bytes are needed. After an error the connection cannot be used any
    /// more, because it is not known where the next frame starts.
    pub fn next_frame(&mut self) -> Result<Option<Frame>, FrameError> {
        let rest = &self.bytes[self.used..];
        let Some(&first) = rest.first() else {
            return Ok(None);
        };
        // The kind is checked as soon as its byte is there, so that a text
        // that is not a frame is noticed at once.
        let kind = Kind::of(first).ok_or(FrameError::NotAFrame)?;
        if rest.len() < HEAD {
            return Ok(None);
        }
        let number =
            u64::from_be_bytes(rest[1..9].try_into().expect("8 bytes"));
        let stream =
            u64::from_be_bytes(rest[9..17].try_into().expect("8 bytes"));
        let length =
            u32::from_be_bytes(rest[17..HEAD].try_into().expect("4 bytes"));
        let end = HEAD + length as usize;
        if rest.len() < end {
            return Ok(None);
        }
        let payload = rest[HEAD..end].to_vec();
        self.used += end;
        Ok(Some(Frame::new(kind, number, stream, payload)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames() -> Vec<Frame> {
        vec![
            Frame::new(Kind::Hello, 0, 0, b"{}".to_vec()),
            Frame::new(Kind::Piece, 1, 9, "{\"é\":1}".as_bytes().to_vec()),
            Frame::new(Kind::LastPiece, u64::MAX, 9, vec![0, 255, 1, 2]),
            Frame::new(Kind::Ack, 7, 0, Vec::new()),
        ]
    }

    fn encoded(frames: &[Frame]) -> Vec<u8> {
        frames
            .iter()
            .flat_map(|frame| frame.encode().unwrap())
            .collect()
    }

    fn all(decoder: &mut Decoder) -> Vec<Frame> {
        std::iter::from_fn(|| decoder.next_frame().unwrap()).collect()
    }

    #[test]
    fn frames_are_read_from_one_piece_of_bytes() {
        let mut decoder = Decoder::default();
        decoder.feed(&encoded(&frames()));
        assert_eq!(all(&mut decoder), frames());
    }

    #[test]
    fn frames_are_read_when_every_byte_arrives_alone() {
        let mut decoder = Decoder::default();
        let mut found = Vec::new();
        for byte in encoded(&frames()) {
            decoder.feed(&[byte]);
            found.extend(all(&mut decoder));
        }
        assert_eq!(found, frames());
    }

    #[test]
    fn text_that_is_not_a_frame_is_an_error() {
        let mut decoder = Decoder::default();
        decoder.feed(b"Last login: Monday");
        assert_eq!(decoder.next_frame(), Err(FrameError::NotAFrame));
    }

    #[test]
    fn an_announced_length_reserves_no_memory() {
        let mut head = vec![Kind::Piece as u8];
        head.extend_from_slice(&1u64.to_be_bytes());
        head.extend_from_slice(&1u64.to_be_bytes());
        head.extend_from_slice(&u32::MAX.to_be_bytes());
        let mut decoder = Decoder::default();
        decoder.feed(&head);
        assert_eq!(decoder.next_frame(), Ok(None));
        assert!(decoder.bytes.capacity() < 1024);
    }
}
