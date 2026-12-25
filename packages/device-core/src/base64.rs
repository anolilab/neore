//! Standard base64 (RFC 4648, with padding), the one encoder of this crate: an npm integrity string, an SSH key
//! fingerprint (which drops the padding) and PowerShell's `-EncodedCommand` all use it.

const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);

    for chunk in bytes.chunks(3) {
        let n = u32::from(chunk[0]) << 16
            | u32::from(*chunk.get(1).unwrap_or(&0)) << 8
            | u32::from(*chunk.get(2).unwrap_or(&0));

        for index in 0..4 {
            if index <= chunk.len() {
                out.push(TABLE[(n >> (18 - 6 * index) & 0x3F) as usize] as char);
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
    fn it_matches_the_standard_vectors() {
        for (bytes, text) in [
            (&b""[..], ""),
            (b"a", "YQ=="),
            (b"ab", "YWI="),
            (b"abc", "YWJj"),
            (b"abcd", "YWJjZA=="),
            (b"Man is distinguished", "TWFuIGlzIGRpc3Rpbmd1aXNoZWQ="),
            (&[0xFF, 0xFE, 0xFD], "//79"),
        ] {
            assert_eq!(encode(bytes), text, "{bytes:?}");
        }
    }
}
