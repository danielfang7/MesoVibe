//! What MesoVibe's desktop app and its browser version share around the engine: the status the
//! panel shows each tick ([`status`]), the Chat Hub's log ([`chat`]), prices and the answers the
//! Prices tab gives ([`prices`]), the price label's decisions ([`label`]), the pictures kept of
//! names the engine can't read as words ([`names`]), the "What MesoVibe sees" picture
//! ([`snapshot`]), and the engine with what its readers learned
//! ([`HostCore`]). Nothing here touches a window, a file or the network, each host does that its
//! own way (the app with Tauri and files, the browser version in the page), and nothing reads a
//! clock: callers pass the time.

pub mod chat;
mod engine;
pub mod label;
pub mod names;
pub mod prices;
pub mod snapshot;
pub mod status;

pub use engine::{HostCore, Kept, Shapes, TickOut};

/// Standard base64 of `bytes`, for the PNG data URLs the panel draws.
pub fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = u32::from(chunk[0]) << 16
            | u32::from(*chunk.get(1).unwrap_or(&0)) << 8
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_the_standard_alphabet() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }
}
