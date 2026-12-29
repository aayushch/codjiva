//! The connection between the app and the Codjiva program that runs on a
//! remote machine.
//!
//! The app starts `ssh`, and the two programs talk through its input and
//! output. That connection can break at any moment: the laptop sleeps, the
//! network changes, a cable is pulled. This crate makes the messages of the
//! two programs survive that.
//!
//!   - [`frame`] turns messages into bytes and bytes into messages.
//!   - [`link`] numbers the frames, keeps each one until the other side has
//!     it, and sends again what was lost when a new connection is made.
//!   - [`queue`] decides what is sent next. It cuts large messages into
//!     pieces, so that a small answer does not wait until a large one has
//!     been sent.
//!
//!   - [`message`] is what the two programs say to each other.
//!   - [`connection`] reads and writes the bytes, on threads of its own.
//!   - [`ssh`] starts `ssh`, and gets the Codjiva program running on the
//!     remote machine.
//!   - [`machine`] is a remote machine as the app sees it. It makes the
//!     connection again when it breaks.

pub mod connection;
pub mod frame;
pub mod link;
pub mod machine;
pub mod message;
pub mod queue;
pub mod ssh;
