//! The paired machine's side of `POST /hosts/service` (`backend/lunora/devices/service-http.ts`). A request is a
//! JSON payload signed under the `service` domain, with the device id, the time and a nonce in it, so it is worth
//! nothing to anyone who reads it, a second time or for another purpose. The secret itself never leaves the machine.

use std::io;
use std::time::Duration;

use serde_json::{json, Value};

use super::http::Http;
use crate::actions::now_ms;
use crate::envelope::{sign_value, Domain, Signed};

const SERVICE_PATH: &str = "/hosts/service";

/// The largest answer: at most three calls of 32 KiB input each, quoted twice.
pub const MAX_ANSWER_BYTES: u64 = 1024 * 1024;

/// What an answer means for the machine. No variant carries text for a log.
#[derive(Debug, PartialEq)]
pub enum Answer {
    Done(Value),
    /// The backend does not take this machine's signature: not paired any more, or a clock too far off, which its own
    /// time tells apart.
    Refused {
        server_now: u64,
    },
    /// This backend does not serve machines (its switch is off), or not yet.
    NotServed,
    /// The backend read the request and will not take it however often it is sent.
    Malformed,
    /// No usable answer: no connection, a limit, a failure on the other side.
    Unreachable,
}

pub struct Client<'a> {
    device_id: &'a str,
    http: &'a (dyn Http + Sync),
    secret: &'a str,
    url: String,
}

fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0u8; N];

    #[cfg(unix)]
    io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut bytes)?;

    #[cfg(windows)]
    crate::winsys::fill_random(&mut bytes)?;

    Ok(bytes)
}

impl<'a> Client<'a> {
    pub fn new(
        http: &'a (dyn Http + Sync),
        backend: &str,
        device_id: &'a str,
        secret: &'a str,
    ) -> Self {
        Client {
            device_id,
            http,
            secret,
            url: format!("{backend}{SERVICE_PATH}"),
        }
    }

    /// Sends one request: `fields` is an object naming the operation, `inner` the signed document it hands over.
    pub fn send(&self, mut fields: Value, inner: Option<&Signed>) -> Answer {
        let Ok(nonce) = random::<16>() else {
            return Answer::Unreachable;
        };

        fields["v"] = json!(1);
        fields["kind"] = json!("service");
        fields["deviceId"] = json!(self.device_id);
        fields["issuedAt"] = json!(now_ms());
        fields["nonce"] = json!(crate::hmac::to_hex(&nonce));

        if let Some(inner) = inner {
            fields["inner"] = json!(inner.signature);
        }

        let mut body = json!(sign_value(self.secret, Domain::Service, &fields));

        if let Some(inner) = inner {
            body["inner"] = json!(inner);
        }

        let Ok(reply) = self.http.post_json(&self.url, &body) else {
            return Answer::Unreachable;
        };

        match (reply.status, reply.body["now"].as_u64()) {
            (200, _) if reply.body.is_object() => Answer::Done(reply.body),
            (401, Some(server_now)) => Answer::Refused { server_now },
            (404, _) => Answer::NotServed,
            (400 | 413, _) => Answer::Malformed,
            _ => Answer::Unreachable,
        }
    }
}

/// The wait before the next attempt: doubled from a second up to a cap, the second half of it random, so machines that
/// lost the backend together do not come back together.
#[derive(Default)]
pub struct Backoff {
    failures: u32,
}

impl Backoff {
    pub fn next(&mut self, cap: Duration) -> Duration {
        let share = random::<1>().map_or(128, |[byte]| byte);

        self.next_with(cap, share)
    }

    fn next_with(&mut self, cap: Duration, share: u8) -> Duration {
        let full = Duration::from_secs(1 << self.failures.min(16)).min(cap);

        self.failures += 1;

        full / 2 + full / 2 * u32::from(share) / 255
    }

    pub fn reset(&mut self) {
        self.failures = 0;
    }
}

#[cfg(test)]
#[path = "client_tests.rs"]
mod tests;
