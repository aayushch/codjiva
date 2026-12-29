//! The address of a folder on a remote machine.
//!
//! The app names an open folder by a text: in the list of recent folders, in
//! `windows.json` and in `sessions.json`. For a folder on the user's own disk
//! the text is its path. For a folder on a remote machine it is an address
//! such as `ssh://build-server/home/ada/shop`.
//!
//! The part after `ssh://` and before the next `/` is what the user would
//! type after the command `ssh`: a name from the ssh config, a host name, or
//! `user@host`. The rest is the path of the folder on that machine. It starts
//! with `/`.

use std::fmt;

const SCHEME: &str = "ssh://";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Address {
    /// What the user would type after the command `ssh`.
    pub machine: String,
    /// The full path of the folder on that machine.
    pub path: String,
}

/// True for the characters of a machine that are written as they are. Every
/// other byte is written as `%` and two hexadecimal digits, so that a `/` in
/// the machine is not read as the start of the path.
fn is_plain(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"-._~@:[]".contains(&byte)
}

/// Reads a text in which some bytes are written as `%` and two hexadecimal
/// digits.
fn decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'%' {
            decoded.push(bytes[at]);
            at += 1;
            continue;
        }
        let digits = text.get(at + 1..at + 3)?;
        decoded.push(u8::from_str_radix(digits, 16).ok()?);
        at += 3;
    }
    String::from_utf8(decoded).ok()
}

impl Address {
    /// Reads an address. Returns `None` for any other text, such as the path
    /// of a folder on the user's own disk.
    pub fn parse(text: &str) -> Option<Address> {
        let rest = text.strip_prefix(SCHEME)?;
        let (machine, path) = rest.split_at(rest.find('/')?);
        let machine = decode(machine)?;
        if machine.is_empty() {
            return None;
        }
        Some(Address {
            machine,
            path: path.to_string(),
        })
    }
}

impl fmt::Display for Address {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(SCHEME)?;
        for byte in self.machine.bytes() {
            if is_plain(byte) {
                write!(f, "{}", byte as char)?;
            } else {
                write!(f, "%{byte:02X}")?;
            }
        }
        f.write_str(&self.path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_read_as_it_was_written() {
        for (machine, path, text) in [
            ("build", "/srv/shop", "ssh://build/srv/shop"),
            ("ada@10.0.0.7", "/", "ssh://ada@10.0.0.7/"),
            ("my box/2", "/a b/ü", "ssh://my%20box%2F2/a b/ü"),
        ] {
            let address = Address {
                machine: machine.into(),
                path: path.into(),
            };
            assert_eq!(address.to_string(), text);
            assert_eq!(Address::parse(text), Some(address));
        }
    }

    #[test]
    fn other_texts_are_not_addresses() {
        for text in ["/srv/shop", "C:\\shop", "ssh://", "ssh://build", ""] {
            assert_eq!(Address::parse(text), None, "{text}");
        }
        assert_eq!(Address::parse("ssh:///srv"), None);
        assert_eq!(Address::parse("ssh://a%2/x"), None);
    }
}
