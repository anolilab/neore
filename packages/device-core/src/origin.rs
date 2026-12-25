//! The host and port of an origin, parsed one way for every address a secret may be sent to (the gateway's address that
//! carries a minted token, the backend address that carries a device secret). Each caller keeps its own policy on top: which
//! schemes, which hosts, whether a development address is allowed.

/// The host and the port of `authority` (`host`, `host:port`, `[v6]` or `[v6]:port`), with nothing after them: a port is
/// digits only and fits 16 bits, a bracketed host is an IPv6 literal, and a host that is not bracketed holds no colon or
/// bracket. `None` for anything else, so `[::1]evil.example` is not `[::1]` and `localhost:80:80` is not `localhost`.
pub fn host_and_port(authority: &str) -> Option<(&str, Option<u16>)> {
    let bracketed = authority.starts_with('[');
    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        let (host, after) = inner.split_once(']')?;

        (
            host,
            if after.is_empty() {
                None
            } else {
                Some(after.strip_prefix(':')?)
            },
        )
    } else {
        match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        }
    };
    let host_ok = !host.is_empty()
        && if bracketed {
            host.bytes()
                .all(|byte| byte.is_ascii_hexdigit() || matches!(byte, b':' | b'.'))
        } else {
            !host.contains(['[', ']'])
        };
    let port = match port {
        None => None,
        Some(digits)
            if (1..=5).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Some(digits.parse().ok()?)
        }
        Some(_) => return None,
    };

    host_ok.then_some((host, port))
}

/// Whether `host` (as [`host_and_port`] gives it) is this machine.
pub fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_host_and_an_optional_port_and_nothing_after_them() {
        for (text, expected) in [
            ("neore.ai", Some(("neore.ai", None))),
            ("localhost:8788", Some(("localhost", Some(8788)))),
            ("127.0.0.1:1", Some(("127.0.0.1", Some(1)))),
            ("[::1]", Some(("::1", None))),
            ("[::1]:8787", Some(("::1", Some(8787)))),
            ("[2001:db8::1]:443", Some(("2001:db8::1", Some(443)))),
            ("", None),
            (":80", None),
            ("host:", None),
            ("host:x", None),
            ("host:+80", None),
            ("host:65536", None),
            ("host:123456", None),
            ("host:80:80", None),
            ("[::1]evil.example", None),
            ("[::1]:x", None),
            ("[::1", None),
            ("[]", None),
            ("[localhost]", None),
            ("::1", None),
            ("[host].example", None),
            ("host]", None),
        ] {
            assert_eq!(host_and_port(text), expected, "{text}");
        }
    }

    #[test]
    fn only_this_machine_is_loopback() {
        for host in ["localhost", "127.0.0.1", "::1"] {
            assert!(is_loopback_host(host), "{host}");
        }

        for host in [
            "localhost.evil.example",
            "127.0.0.1.evil.example",
            "0.0.0.0",
            "neore.ai",
            "",
        ] {
            assert!(!is_loopback_host(host), "{host}");
        }
    }
}
