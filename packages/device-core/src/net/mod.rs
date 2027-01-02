//! The HTTP client both outbound features share: the MCP bridge (`mcp_bridge.rs`) and the agent's model calls
//! (`agent/`). One place for what a request that carries a key or a header must never do: follow a redirect to another
//! host, or go through a proxy nobody chose for it. Both name the other side in their messages (`subject`), and neither
//! reports an error's own text, which can name the host.

pub mod sse;

use std::io;
use std::time::Duration;

#[derive(Clone, Copy, Debug)]
pub struct Timeouts {
    pub connect: Duration,
    /// Between two reads of a body: a stream that stalls. `None` leaves that to the whole-call limit.
    pub read: Option<Duration>,
    /// The whole call.
    pub total: Duration,
}

pub fn agent(timeouts: Timeouts) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_connect(Some(timeouts.connect))
        .timeout_per_read(timeouts.read)
        .timeout_global(Some(timeouts.total))
        // A redirect would carry the headers to another host. A 3xx is answered as an error instead.
        .max_redirects(0)
        .max_redirects_will_error(false)
        // An error status carries the other side's reason in its body, which the caller reads.
        .http_status_as_error(false)
        // A proxy variable must never route the person's headers (the sandbox clears the environment anyway).
        .proxy(None)
        .build()
        .into()
}

/// The text a failed request is reported with.
pub fn describe(error: &ureq::Error, subject: &str) -> String {
    match error {
        ureq::Error::Timeout(_) => format!("{subject} did not answer in time"),
        ureq::Error::HostNotFound => format!("{subject}'s host name was not found"),
        ureq::Error::ConnectionFailed => format!("could not connect to {subject}"),
        ureq::Error::Io(error) if error.kind() == io::ErrorKind::ConnectionRefused => {
            format!("could not connect to {subject}")
        }
        ureq::Error::BodyExceedsLimit(_) => format!("{subject}'s answer was too large"),
        ureq::Error::Tls(_) | ureq::Error::Rustls(_) => format!(
            "{subject}'s TLS certificate was not accepted (only publicly trusted certificates are)"
        ),
        ureq::Error::Io(_) => format!("the connection to {subject} failed"),
        _ => format!("the request to {subject} failed"),
    }
}

/// Whether a request failed because the other side's certificate was not accepted: another try ends the same way.
pub fn is_certificate(error: &ureq::Error) -> bool {
    matches!(error, ureq::Error::Tls(_) | ureq::Error::Rustls(_))
}

/// The text a read that failed in the middle of a body is reported with.
pub fn read_failure(error: &io::Error, subject: &str) -> String {
    match error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<ureq::Error>())
    {
        Some(inner) => describe(inner, subject),
        // The event stream's own limits (`sse::Limits`).
        None if error.kind() == io::ErrorKind::InvalidData => {
            format!("{subject}'s answer was too large")
        }
        None => format!("{subject}'s answer could not be read"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_certificate_failure_is_one() {
        assert!(is_certificate(&ureq::Error::Tls("bad certificate")));
        assert!(!is_certificate(&ureq::Error::ConnectionFailed));
        assert!(!is_certificate(&ureq::Error::HostNotFound));
    }
}
