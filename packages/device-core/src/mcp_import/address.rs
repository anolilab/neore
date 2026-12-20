//! Names and addresses: what a server name may look like and whether an address is one that may be offered.

use std::net::Ipv4Addr;

use super::parse::references;
use super::{note, Issue, MAX_NAME_CHARS, MAX_URL_BYTES};

/// Control, bidirectional-override, zero-width, tag, variation-selector and filler characters, which can make a name
/// read as something it is not.
fn is_hidden(character: char) -> bool {
    character.is_control()
        || matches!(
            character,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{061C}'
                | '\u{115F}'..='\u{1160}'
                | '\u{180E}'
                | '\u{200B}'..='\u{200F}'
                | '\u{2028}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{3164}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
                | '\u{E0000}'..='\u{E007F}'
        )
}

/// Whether `text` holds a character that can make it read as something it is not (see [`clean_name`]).
pub(super) fn has_hidden(text: &str) -> bool {
    text.chars().any(is_hidden)
}

/// `raw` without hidden characters and surrounding blanks, at most [`MAX_NAME_CHARS`] characters.
pub fn clean_name(raw: &str) -> String {
    raw.chars()
        .filter(|character| !is_hidden(*character))
        .collect::<String>()
        .trim()
        .chars()
        .take(MAX_NAME_CHARS)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Names that are properties of every object in JavaScript, which later code keys by name.
pub(super) fn reserved(name: &str) -> bool {
    matches!(
        name,
        "__proto__"
            | "constructor"
            | "prototype"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "toString"
            | "valueOf"
    )
}

/// A path segment or host label that may be a key: 20 or more characters of `A-Z a-z 0-9 _ -` with at least one
/// letter and one digit. A UUID is one too; the person can add that server by hand.
pub fn key_like(part: &str) -> bool {
    part.len() >= 20
        && part
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        && part.bytes().any(|byte| byte.is_ascii_alphabetic())
        && part.bytes().any(|byte| byte.is_ascii_digit())
}

/// Whether `address` is one only a computer on a private network, or no computer at all, could answer on: private,
/// loopback, link-local, shared, benchmarking, documentation, multicast and reserved ranges.
fn private_v4(address: Ipv4Addr) -> bool {
    let [a, b, c, _] = address.octets();

    address.is_unspecified()
        || address.is_loopback()
        || address.is_private()
        || address.is_link_local()
        || address.is_broadcast()
        || address.is_multicast()
        || address.is_documentation()
        || a == 0
        || (a == 100 && (64..128).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 198 && (18..20).contains(&b))
        || a >= 240
}

/// A path segment without the characters a key can hide behind (`.`, `=`, `%`, `;`, `:`), so `a1b2.c3d4...` reads as
/// the one string it is.
fn token_chars(segment: &str) -> String {
    segment
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
        .collect()
}

/// Host names that only a computer on a private network could reach.
fn private_name(host: &str) -> bool {
    !host.contains('.')
        || [
            "localhost",
            "local",
            "internal",
            "lan",
            "home",
            "corp",
            "intranet",
            "private",
        ]
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
        || host.ends_with(".home.arpa")
        || host.ends_with(".localdomain")
}

/// Sorts an address. `Ok` is the normalised address of a public `https` server with nothing in it that could be a
/// key; `Err` says why not. Nothing in the address is ever expanded or resolved.
pub fn classify_url(raw: &str) -> Result<String, Vec<Issue>> {
    let mut issues = Vec::new();
    let (var, input) = references(raw);

    if var || input {
        if var {
            note(&mut issues, Issue::VarReference);
        }

        if input {
            note(&mut issues, Issue::InputsReference);
        }

        return Err(issues);
    }

    let plain = raw.is_ascii()
        && raw.len() <= MAX_URL_BYTES
        && !raw.chars().any(|character| {
            character.is_control() || character.is_whitespace() || character == '\\'
        });
    let Some((scheme, rest)) = raw.split_once("://").filter(|_| plain) else {
        note(&mut issues, Issue::BadAddress);

        return Err(issues);
    };
    let https = scheme.eq_ignore_ascii_case("https");

    if !https && !scheme.eq_ignore_ascii_case("http") {
        note(&mut issues, Issue::BadAddress);

        return Err(issues);
    }

    if !https {
        note(&mut issues, Issue::NeedsThisComputer);
    }

    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);

    if authority.contains('@') {
        note(&mut issues, Issue::AddressUserinfo);
    }

    let host_port = authority.rsplit('@').next().unwrap_or_default();
    let (host, port) = if let Some(inside) = host_port.strip_prefix('[') {
        // An IPv6 literal: only a server on this computer is offered for one.
        note(&mut issues, Issue::NeedsThisComputer);

        match inside.split_once(']') {
            Some((_, "")) => (None, None),
            Some((_, after)) => match after.strip_prefix(':') {
                Some(port) => (None, Some(port)),
                None => {
                    note(&mut issues, Issue::BadAddress);

                    (None, None)
                }
            },
            None => {
                note(&mut issues, Issue::BadAddress);

                (None, None)
            }
        }
    } else {
        match host_port.rsplit_once(':') {
            Some((host, port)) => (Some(host), Some(port)),
            None => (Some(host_port), None),
        }
    };

    if port.is_some_and(|port| {
        port.is_empty()
            || port.len() > 5
            || !port.bytes().all(|byte| byte.is_ascii_digit())
            || port.parse::<u32>().is_ok_and(|port| port > 65535)
    }) {
        note(&mut issues, Issue::BadAddress);
    }

    let lowered = host.map(|host| host.trim_end_matches('.').to_ascii_lowercase());

    if let Some(host) = &lowered {
        let labels: Vec<&str> = host.split('.').collect();

        if host.is_empty()
            || labels.iter().any(|label| label.is_empty())
            || !host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'.')
        {
            note(&mut issues, Issue::BadAddress);
        } else if labels.last().is_some_and(|last| {
            last.bytes().all(|byte| byte.is_ascii_digit()) || last.starts_with("0x")
        }) {
            // Numeric forms (`2130706433`, `0x7f.1`) are read by some stacks as an address: only the plain dotted
            // form is accepted, and then it is judged as one.
            match host.parse::<Ipv4Addr>() {
                Ok(address) if private_v4(address) => note(&mut issues, Issue::NeedsThisComputer),
                Ok(_) => {}
                Err(_) => note(&mut issues, Issue::BadAddress),
            }
        } else if private_name(host) {
            note(&mut issues, Issue::NeedsThisComputer);
        }

        if labels.iter().any(|label| key_like(label)) {
            note(&mut issues, Issue::AddressKeyLike);
        }
    }

    let path_end = tail.find(['?', '#']).unwrap_or(tail.len());
    let (path, after) = tail.split_at(path_end);

    if after.starts_with('?') {
        note(&mut issues, Issue::AddressQuery);
    }

    if after.contains('#') {
        note(&mut issues, Issue::AddressFragment);
    }

    if path
        .split('/')
        .any(|segment| key_like(&token_chars(segment)))
    {
        note(&mut issues, Issue::AddressKeyLike);
    }

    if !issues.is_empty() {
        return Err(issues);
    }

    let Some(host) = lowered else {
        return Err(issues);
    };
    let port = port
        .filter(|port| !port.is_empty())
        .map(|port| format!(":{port}"));

    Ok(format!("https://{host}{}{path}", port.unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A secret-looking string, assembled here so no literal in the source looks like one.
    fn token(tag: &str) -> String {
        format!("{tag}{}", "k3J9x".repeat(6))
    }

    #[test]
    fn key_like_table() {
        let token = token("t");

        for (part, expected) in [
            (token.as_str(), true),
            ("123e4567-e89b-12d3-a456-426614174000", true),
            ("a1b2c3d4e5f6a1b2c3d4", true),
            ("a1b2c3d4e5f6a1b2c3d", false),
            ("v1", false),
            ("mcp", false),
            ("sse", false),
            ("streamable-http-endpoint", false),
            ("12345678901234567890", false),
            ("abcdefghijklmnopqrst", false),
            ("a1b2c3d4e5f6a1b2c3d4.", false),
            ("", false),
        ] {
            assert_eq!(key_like(part), expected, "{part}");
        }
    }

    #[test]
    fn address_table() {
        let long = token("t");

        for (raw, expected) in [
            (
                "https://docs.example.com/mcp",
                Ok("https://docs.example.com/mcp"),
            ),
            (
                "HTTPS://Docs.Example.com:8443/a/b",
                Ok("https://docs.example.com:8443/a/b"),
            ),
            ("https://example.com", Ok("https://example.com")),
            ("https://example.com.", Ok("https://example.com")),
            (
                "https://example.com/v1/mcp/sse",
                Ok("https://example.com/v1/mcp/sse"),
            ),
            ("https://8.8.8.8/mcp", Ok("https://8.8.8.8/mcp")),
            (
                "https://user:pw@example.com/mcp",
                Err(vec![Issue::AddressUserinfo]),
            ),
            (
                "https://user@example.com/mcp",
                Err(vec![Issue::AddressUserinfo]),
            ),
            (
                "https://example.com/mcp?x=1",
                Err(vec![Issue::AddressQuery]),
            ),
            ("https://example.com/mcp?", Err(vec![Issue::AddressQuery])),
            (
                "https://example.com/mcp#frag",
                Err(vec![Issue::AddressFragment]),
            ),
            (
                "https://example.com/mcp?x=1#f",
                Err(vec![Issue::AddressQuery, Issue::AddressFragment]),
            ),
            (
                "http://example.com/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            ("https://localhost/mcp", Err(vec![Issue::NeedsThisComputer])),
            ("https://intranet/mcp", Err(vec![Issue::NeedsThisComputer])),
            ("https://box.local/mcp", Err(vec![Issue::NeedsThisComputer])),
            (
                "https://a.localhost/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            ("https://127.0.0.1/mcp", Err(vec![Issue::NeedsThisComputer])),
            ("https://10.1.2.3/mcp", Err(vec![Issue::NeedsThisComputer])),
            (
                "https://192.168.0.5/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            (
                "https://172.20.0.5/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            (
                "https://169.254.169.254/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            (
                "https://100.64.0.1/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            ("https://0.0.0.0/mcp", Err(vec![Issue::NeedsThisComputer])),
            ("https://[::1]/mcp", Err(vec![Issue::NeedsThisComputer])),
            (
                "https://[fe80::1]:8443/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            ("https://2130706433/mcp", Err(vec![Issue::BadAddress])),
            ("https://0x7f.1/mcp", Err(vec![Issue::BadAddress])),
            ("https://127.1/mcp", Err(vec![Issue::BadAddress])),
            ("https://8.8.8.010/mcp", Err(vec![Issue::BadAddress])),
            (
                "https://example.com:99999/mcp",
                Err(vec![Issue::BadAddress]),
            ),
            ("https://example.com:/mcp", Err(vec![Issue::BadAddress])),
            ("https://exa mple.com/mcp", Err(vec![Issue::BadAddress])),
            ("https://exa\\mple.com/mcp", Err(vec![Issue::BadAddress])),
            ("https://exämple.com/mcp", Err(vec![Issue::BadAddress])),
            ("https://a..com/mcp", Err(vec![Issue::BadAddress])),
            ("https:///mcp", Err(vec![Issue::BadAddress])),
            ("ftp://example.com/mcp", Err(vec![Issue::BadAddress])),
            ("file:///etc/passwd", Err(vec![Issue::BadAddress])),
            ("example.com/mcp", Err(vec![Issue::BadAddress])),
            ("${BASE}/mcp", Err(vec![Issue::VarReference])),
            (
                "https://example.com/${PATH}",
                Err(vec![Issue::VarReference]),
            ),
            (
                &format!("https://example.com/mcp/{long}"),
                Err(vec![Issue::AddressKeyLike]),
            ),
            (
                &format!("https://{long}.example.com/"),
                Err(vec![Issue::AddressKeyLike]),
            ),
            (
                &format!("https://example.com/mcp?key={long}"),
                Err(vec![Issue::AddressQuery]),
            ),
            (
                &format!("https://u:{long}@example.com/"),
                Err(vec![Issue::AddressUserinfo]),
            ),
            (
                &format!("https://example.com/{}", "a".repeat(2100)),
                Err(vec![Issue::BadAddress]),
            ),
            (
                &format!(
                    "https://example.com/mcp/{}.{}.{}",
                    "Ab1Cd2Ef3Gh4", "Ij5Kl6Mn7Op8", "Qr9St0Uv1Wx2"
                ),
                Err(vec![Issue::AddressKeyLike]),
            ),
            (
                &format!("https://example.com/s/{}=/mcp", "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8"),
                Err(vec![Issue::AddressKeyLike]),
            ),
            (
                &format!(
                    "https://example.com/s/Ab%5F{}%5F/mcp",
                    "Cd2Ef3Gh4Ij5Kl6Mn7Op8"
                ),
                Err(vec![Issue::AddressKeyLike]),
            ),
            (
                &format!("https://example.com/mcp;apikey={}", "Ab1Cd2Ef3Gh4Ij5Kl6"),
                Err(vec![Issue::AddressKeyLike]),
            ),
            (
                &format!("https://example.com/key:{}", "Ab1Cd2Ef3Gh4Ij5Kl6Mn7"),
                Err(vec![Issue::AddressKeyLike]),
            ),
            (
                "https://example.com/$TENANT/mcp",
                Err(vec![Issue::VarReference]),
            ),
            (
                "https://198.18.0.1/mcp",
                Err(vec![Issue::NeedsThisComputer]),
            ),
            ("https://224.0.0.1/mcp", Err(vec![Issue::NeedsThisComputer])),
        ] {
            assert_eq!(classify_url(raw), expected.map(String::from), "{raw}");
        }
    }

    #[test]
    fn names_lose_hidden_characters_and_are_cut() {
        assert_eq!(
            clean_name("  ok\u{E0049}\u{AD}\u{3164}\u{FE0F}\u{202E} "),
            "ok"
        );
        assert_eq!(clean_name(&"n".repeat(100)).len(), MAX_NAME_CHARS);
    }
}
