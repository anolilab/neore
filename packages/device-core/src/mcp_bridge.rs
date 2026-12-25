//! `neore-host mcp-bridge`: a local MCP server over stdio that relays each JSON-RPC message to one MCP server over
//! Streamable HTTP (MCP revision 2025-06-18), so a server on the person's own network is reached as one more stdio
//! server: spawned by `mcp.rs`, under the same sandbox and the server's own network tier. The addon never links it.
//!
//! The address and headers come from the environment ([`URL_VAR`], [`HEADERS_VAR`]), never from argv, which other
//! processes can read and the add-server confirmation prints. Nothing this writes (stdout errors, stderr) names the
//! address or a header value: a call's error text reaches the chat, and the cloud must learn only the server's name.
//!
//! Each message is one POST. A reply is one JSON object or an event stream; every message in it goes to stdout as one
//! line, and `mcp.rs` answers the server's own requests (a ping; it offers nothing else). Redirects are not followed (a
//! header such as `Authorization` would go to another host), no proxy is read from the environment, and a reply is
//! capped. A request the server answers with a 404 (the session ended) gets `mcp::SESSION_GONE`, and so does every
//! request after it, without being sent. `mcp.rs` reads that error, stops the bridge and sends the call once more to a
//! new one, which opens a new session.

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde_json::{json, Value};
use ureq::http::{HeaderName, HeaderValue, Uri};

use crate::mcp::SESSION_GONE;
use crate::net;

/// The server's address: `http://` or `https://`, no user name or password in it.
pub const URL_VAR: &str = "NEORE_MCP_BRIDGE_URL";
/// The headers sent with every request, as one JSON object of strings (absent or empty = none).
pub const HEADERS_VAR: &str = "NEORE_MCP_BRIDGE_HEADERS";

/// A file that holds the headers instead, and marks the address as the desktop app's own server on this computer: a coding
/// agent starts this bridge from its configuration, which it may put on a command line that other accounts can read, so
/// only the file's path stands there. Together with [`HEADERS_VAR`] it is refused.
pub const HEADERS_FILE_VAR: &str = "NEORE_MCP_BRIDGE_HEADERS_FILE";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Longer than a tool call may take (`actions::MCP_CALL_TIMEOUT`), so the caller gives up first and says why.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(150);
/// The app's own server answers a call only after the person said yes to it, which may take as long as a permission
/// request waits.
const OWN_SERVER_TIMEOUT: Duration = Duration::from_secs(35 * 60);
/// More than [`MAX_HEADERS`] of any use hold.
const MAX_HEADERS_FILE_BYTES: u64 = 64 * 1024;
/// One reply: a JSON object or a whole event stream.
const MAX_REPLY_BYTES: u64 = 16 * 1024 * 1024;
/// One message from the client. Each request, running or waiting for a slot, holds its own.
const MAX_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
const MAX_URL_BYTES: usize = 2048;
const MAX_HEADERS: usize = 32;
const MAX_HEADER_VALUE_BYTES: usize = 8192;
/// Requests relayed at once; more wait in their own thread, never in the reader, which a reply to the server (a ping's)
/// must always get through. `mcp.rs` waits for each one, so more than one is rare.
const MAX_IN_FLIGHT: usize = 8;
/// Requests that may wait for a slot. Past that, a request is answered as busy at once.
const MAX_WAITING: usize = 64;
/// Headers the bridge sets itself, or that would change how a request is framed.
const RESERVED_HEADERS: &[&str] = &[
    "accept",
    "connection",
    "content-length",
    "content-type",
    "host",
    "mcp-protocol-version",
    "mcp-session-id",
    "transfer-encoding",
];

/// A secret shorter than this stays in what the server says: replacing it could garble an answer. So a credential (a
/// header's, a cookie's, or one in the address's query) must be at least this long.
const MIN_REDACTED_BYTES: usize = 8;

/// Where the bridge sends, checked once at start.
#[derive(Debug)]
pub struct Target {
    url: String,
    headers: Vec<(HeaderName, HeaderValue)>,
    /// What nothing the server says may carry on to the chat.
    secrets: Secrets,
    /// How long one request may take, the whole answer included.
    timeout: Duration,
}

/// The secrets blanked from what the server says.
#[derive(Clone, Debug, Default)]
struct Secrets {
    /// Credentials, cookie and query values, path segments, the address: wherever they appear, longest first.
    anywhere: Vec<String>,
    /// Too short to blank wherever they appear without garbling an answer (a host such as `nas`): blanked as whole
    /// words.
    words: Vec<String>,
}

/// Replaces every `secret` in `text`, in any ASCII case: a host name has none, and a token in another case is as good
/// as blanked. Lowercasing keeps every byte where it is, so the found places hold in `text` too.
fn scrub(text: &mut String, secrets: &Secrets) {
    let found = secrets
        .anywhere
        .iter()
        .map(|secret| (secret, false))
        .chain(secrets.words.iter().map(|word| (word, true)));

    for (secret, whole_word) in found {
        let (haystack, needle) = (text.to_ascii_lowercase(), secret.to_ascii_lowercase());

        if needle.is_empty() || !haystack.contains(&needle) {
            continue;
        }

        let bytes = haystack.as_bytes();
        let word_byte = |at: Option<&u8>| at.is_some_and(|byte| byte.is_ascii_alphanumeric());
        let mut scrubbed = String::with_capacity(text.len());
        let mut from = 0;

        for (at, _) in haystack.match_indices(&needle) {
            let end = at + needle.len();

            if whole_word
                && (word_byte(at.checked_sub(1).and_then(|before| bytes.get(before)))
                    || word_byte(bytes.get(end)))
            {
                continue;
            }

            scrubbed.push_str(&text[from..at]);
            scrubbed.push_str("[redacted]");
            from = end;
        }

        scrubbed.push_str(&text[from..]);
        *text = scrubbed;
    }
}

/// Longest first, so a whole value is replaced before a part of it.
fn sort_longest_first(secrets: &mut Vec<String>) {
    secrets.sort_by(|one, other| other.len().cmp(&one.len()).then_with(|| one.cmp(other)));
    secrets.dedup();
}

/// Replaces every `secret` in the strings of `value`, object keys included (a tool's schema names its fields by them).
fn redact(value: &mut Value, secrets: &Secrets) {
    match value {
        Value::String(text) => scrub(text, secrets),
        // A credential of digits can come back as a number.
        Value::Number(number) => {
            let written = number.to_string();
            let mut text = written.clone();

            scrub(&mut text, secrets);

            // Parsing can respell it (`12345678e7`): the value is compared too, an integer exactly. Only a large one, so a
            // secret like `00000000` does not blank every zero.
            let integer = number
                .as_i64()
                .map(i128::from)
                .or_else(|| number.as_u64().map(i128::from));
            let same_value = match integer {
                Some(integer) => {
                    integer.unsigned_abs() >= 10_000_000
                        && secrets
                            .anywhere
                            .iter()
                            .any(|secret| match secret.parse::<i128>() {
                                Ok(secret) => secret == integer,
                                // A float spelling, exact only while the integer fits a float.
                                Err(_) => {
                                    integer.unsigned_abs() < 1 << 53
                                        && secret.parse::<f64>().ok() == Some(integer as f64)
                                }
                            })
                }
                None => number.as_f64().is_some_and(|number| {
                    number.abs() >= 1e7
                        && secrets
                            .anywhere
                            .iter()
                            .any(|secret| secret.parse::<f64>().ok() == Some(number))
                }),
            };

            if same_value {
                *value = Value::String("[redacted]".into());
            } else if text != written {
                *value = Value::String(text);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| redact(item, secrets)),
        Value::Object(fields) => {
            let mut kept = serde_json::Map::new();
            // The next suffix to try for each key, so many keys that blank alike do not each search from the start.
            let mut next: HashMap<String, usize> = HashMap::new();

            for (mut key, mut item) in std::mem::take(fields) {
                scrub(&mut key, secrets);
                redact(&mut item, secrets);

                // Two keys can blank to the same text: neither field is lost.
                let mut unique = key.clone();

                while kept.contains_key(&unique) {
                    let count = next.entry(key.clone()).or_insert(2);

                    unique = format!("{key} ({count})");
                    *count += 1;
                }

                kept.insert(unique, item);
            }

            *fields = kept;
        }
        _ => {}
    }
}

/// Whether a header or a query parameter carries a credential by its name. Its secret must be long enough to blank out
/// of what the server says (`MIN_REDACTED_BYTES`), or the address or header is refused.
/// By whole words, split at punctuation and at a capital (`x-api-key`, `access_token`, `clientSecret` are; `max_tokens` or
/// `author` is not).
fn holds_a_credential(name: &str) -> bool {
    let mut words = String::with_capacity(name.len() * 2);
    let mut previous: Option<char> = None;

    for character in name.chars() {
        if character.is_ascii_uppercase()
            && previous.is_some_and(|before| before.is_ascii_lowercase())
        {
            words.push('-');
        }

        words.push(character.to_ascii_lowercase());
        previous = Some(character);
    }

    let words: Vec<&str> = words.split(['-', '_', '.']).collect();

    // Each word, and each run of words read as one (`session` + `id`, `access` + `token`).
    (0..words.len()).any(|first| {
        (first + 1..=words.len()).any(|end| {
            matches!(
                words[first..end].concat().as_str(),
                "auth"
                    | "authorization"
                    | "cookie"
                    | "token"
                    | "key"
                    | "secret"
                    | "password"
                    | "passwd"
                    | "apikey"
                    | "accesstoken"
                    | "authtoken"
                    | "apitoken"
                    | "refreshtoken"
                    | "clientsecret"
                    | "sessionid"
            )
        })
    })
}

/// A header's credential: the whole value, and the part after its scheme (`Bearer <credential>`, however spaced), each
/// as written and unquoted (`"<token>"`).
fn credentials(value: &str) -> impl Iterator<Item = &str> {
    [
        Some(value),
        value
            .split_once(|character: char| character.is_ascii_whitespace())
            .map(|(_, credential)| credential.trim()),
    ]
    .into_iter()
    .flatten()
    .flat_map(|credential| [credential, credential.trim_matches('"')])
}

/// The `user:password` a `Basic` credential carries, decoded, as the server reads it.
fn basic_login(value: &str) -> Option<String> {
    let (scheme, encoded) = value
        .trim()
        .split_once(|character: char| character.is_ascii_whitespace())?;

    if !scheme.eq_ignore_ascii_case("basic") {
        return None;
    }

    let mut bits = 0_u32;
    let mut count = 0;
    let mut decoded = Vec::new();

    for byte in encoded.trim().bytes().take_while(|byte| *byte != b'=') {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };

        bits = (bits << 6) | u32::from(value);
        count += 6;

        if count >= 8 {
            count -= 8;
            decoded.push((bits >> count) as u8);
        }
    }

    String::from_utf8(decoded).ok()
}

/// The `name=value` pairs of a cookie header or a query string, split on `separator`.
fn pairs(text: &str, separator: char) -> impl Iterator<Item = (&str, &str)> {
    text.split(separator)
        .filter_map(|pair| pair.trim().split_once('='))
}

/// `%XX` and `+` decoded, as a server reads a query string. Anything that does not decode stays as it is.
fn percent_decoded(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;

    while at < bytes.len() {
        let hex = bytes
            .get(at + 1..at + 3)
            .and_then(|hex| std::str::from_utf8(hex).ok())
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());

        match (bytes[at], hex) {
            (b'%', Some(byte)) => {
                decoded.push(byte);
                at += 3;
            }
            (b'+', _) => {
                decoded.push(b' ');
                at += 1;
            }
            (byte, _) => {
                decoded.push(byte);
                at += 1;
            }
        }
    }

    String::from_utf8_lossy(&decoded).into_owned()
}

/// Checks the address and headers. The errors name neither the address nor a header value.
pub fn parse_target(url: &str, headers: &str) -> Result<Target, String> {
    let invalid = || "the server address is not a valid URL".to_owned();

    if url.len() > MAX_URL_BYTES || url.chars().any(char::is_whitespace) {
        return Err(invalid());
    }

    let uri: Uri = url.parse().map_err(|_| invalid())?;

    if !matches!(uri.scheme_str(), Some("http" | "https")) {
        return Err("the server address must start with http:// or https://".into());
    }

    let authority = uri.authority().ok_or("the server address has no host")?;

    if authority.as_str().contains('@') {
        return Err(
            "the server address must not hold a user name or password; send them as a header"
                .into(),
        );
    }

    if authority.host().is_empty() {
        return Err("the server address has no host".into());
    }

    let given: BTreeMap<String, String> = if headers.trim().is_empty() {
        BTreeMap::new()
    } else {
        serde_json::from_str(headers)
            .map_err(|_| "the headers must be one JSON object of strings".to_owned())?
    };

    if given.len() > MAX_HEADERS {
        return Err(format!("at most {MAX_HEADERS} headers"));
    }

    let mut parsed = Vec::with_capacity(given.len());

    for (written, value) in &given {
        let name = HeaderName::from_bytes(written.as_bytes())
            .map_err(|_| "a header name is not valid".to_owned())?;

        if RESERVED_HEADERS.contains(&name.as_str()) {
            return Err(format!("the header {name} is set by the bridge"));
        }

        if value.len() > MAX_HEADER_VALUE_BYTES {
            return Err(format!("the value of {name} is too long"));
        }

        let mut header = HeaderValue::from_str(value)
            .map_err(|_| format!("the value of {name} is not valid"))?;

        let cookies = pairs(value, ';')
            .filter(|_| name == "cookie")
            .map(|(_, cookie)| cookie);

        // A compound credential's own credentials (`id=client,secret=…`): a field named as one. The scheme before the
        // first field (`Digest username`) is not part of its name.
        let fields = pairs(value, ',')
            .chain(pairs(value, ';'))
            .filter(|(field, _)| {
                holds_a_credential(
                    field
                        .rsplit(|character: char| character.is_ascii_whitespace())
                        .next()
                        .unwrap_or(field),
                )
            })
            .map(|(_, secret)| secret.trim_matches('"'));
        let login = basic_login(value);
        let phrase = login
            .as_deref()
            .and_then(|login| login.split_once(':'))
            .map(|(_, phrase)| phrase);

        // As written: the parsed name is lowercased, which hides `clientSecret`'s words.
        if holds_a_credential(written)
            && credentials(value)
                .chain(cookies)
                .chain(fields)
                .chain(phrase)
                .any(|secret| secret.len() < MIN_REDACTED_BYTES)
        {
            return Err(format!(
                "the value of {name} is too short to keep out of the chat ({MIN_REDACTED_BYTES} characters at least)"
            ));
        }

        header.set_sensitive(true);
        parsed.push((name, header));
    }

    let raw_query = uri.query().unwrap_or_default();
    // As the server reads them: decoded.
    let query: Vec<(String, String)> = pairs(raw_query, '&')
        .map(|(name, value)| (percent_decoded(name), percent_decoded(value)))
        .collect();

    if query
        .iter()
        .any(|(name, value)| holds_a_credential(name) && value.len() < MIN_REDACTED_BYTES)
    {
        return Err(format!(
            "a credential in the server address is too short to keep out of the chat ({MIN_REDACTED_BYTES} characters at least)"
        ));
    }

    // Each header's credential, each cookie's value and each field of a compound one (`Digest …, response="…"`); each
    // name and value in the address's query and each segment of its path (`/mcp/<key>`), as written and decoded.
    let path: Vec<String> = uri.path().split('/').map(percent_decoded).collect();
    // The address itself: the cloud learns only the server's name.
    let address = [authority.as_str(), authority.host()];
    // A `Basic` login decoded: the pair, the user and the password.
    let logins: Vec<String> = given
        .values()
        .filter_map(|value| basic_login(value))
        .collect();
    let mut secrets: Vec<String> = given
        .values()
        .flat_map(|value| {
            credentials(value)
                // As written and unquoted, the way the length check reads them.
                .chain(
                    pairs(value, ';')
                        .chain(pairs(value, ','))
                        .flat_map(|(_, field)| [field, field.trim_matches('"')]),
                )
        })
        .chain(
            query
                .iter()
                .flat_map(|(name, value)| [name.as_str(), value.as_str()]),
        )
        .chain(pairs(raw_query, '&').flat_map(|(name, value)| [name, value]))
        .chain(path.iter().map(String::as_str))
        .chain(address)
        .chain(uri.path().split('/'))
        .chain(logins.iter().flat_map(|login| {
            let (user, phrase) = login.split_once(':').unwrap_or((login, ""));

            [login.as_str(), user, phrase]
        }))
        .filter(|secret| secret.len() >= MIN_REDACTED_BYTES)
        .map(str::to_owned)
        .collect();

    // A non-ASCII letter has a case that the ASCII-blind match does not see: both its cases are listed too.
    let cased: Vec<String> = secrets
        .iter()
        .filter(|secret| !secret.is_ascii())
        .flat_map(|secret| [secret.to_lowercase(), secret.to_uppercase()])
        .collect();

    secrets.extend(cased);
    sort_longest_first(&mut secrets);

    // A short host (`nas`) is still the address: blanked where it stands as a word.
    let host = authority.host().to_owned();
    let words = if host.len() < MIN_REDACTED_BYTES {
        vec![host]
    } else {
        Vec::new()
    };

    Ok(Target {
        url: url.to_owned(),
        headers: parsed,
        secrets: Secrets {
            anywhere: secrets,
            words,
        },
        timeout: REQUEST_TIMEOUT,
    })
}

/// The desktop app's own server: on this computer's loopback address alone, whatever else the address says. The headers are
/// as secret as any; the address is no secret, and blanking `127.0.0.1` would garble what a server says about it.
pub fn parse_own_target(url: &str, headers: &str) -> Result<Target, String> {
    let mut target = parse_target(url, headers)?;
    let uri: Uri = url
        .parse()
        .map_err(|_| "the server address is not a valid URL".to_owned())?;
    let authority = uri.authority().map_or("", |authority| authority.as_str());

    if uri.scheme_str() != Some("http") || uri.host() != Some("127.0.0.1") {
        return Err("a headers file goes to a server on this computer only".into());
    }

    target
        .secrets
        .anywhere
        .retain(|secret| secret != "127.0.0.1" && secret != authority);
    target.timeout = OWN_SERVER_TIMEOUT;

    Ok(target)
}

/// The session headers a request carries: what the server said at `initialize`.
#[derive(Clone, Default)]
struct Headers {
    id: Option<HeaderValue>,
    version: Option<HeaderValue>,
}

fn version_of(answer: &Value) -> Option<HeaderValue> {
    answer
        .pointer("/result/protocolVersion")
        .and_then(Value::as_str)
        .and_then(|version| HeaderValue::from_str(version).ok())
}

fn is_initialize(message: &Value) -> bool {
    message.get("method").and_then(Value::as_str) == Some("initialize")
}

/// How one POST ended.
enum Sent {
    /// The answer to a request.
    Answered(Value),
    /// Taken with nothing to say back (a notification or a response).
    Accepted,
    /// The server no longer knows the session.
    SessionGone,
    Failed(String),
}

/// What the person's MCP server is called in every message.
const SUBJECT: &str = "the MCP server";

/// What one answer of the server may hold: a message of a tool result can be large, but not without end.
const STREAM_LIMITS: net::sse::Limits = net::sse::Limits {
    line: 64 * 1024 * 1024,
    event: 64 * 1024 * 1024,
    stream: 1024 * 1024 * 1024,
};

fn agent(total: Duration) -> ureq::Agent {
    net::agent(net::Timeouts {
        connect: CONNECT_TIMEOUT,
        read: None,
        total,
    })
}

fn describe(error: &ureq::Error) -> String {
    net::describe(error, SUBJECT)
}

fn read_failure(error: &io::Error) -> String {
    net::read_failure(error, SUBJECT)
}

fn error_reply(id: &Value, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": message } })
}

/// The client's id when `message` is a request; `None` for a notification or a response.
fn request_id(message: &Value) -> Option<&Value> {
    message.get("method").and(message.get("id"))
}

/// Whether `message` is the response to the request `id`. Anything else must not reach that request's caller.
fn is_answer_to(message: &Value, id: &Value) -> bool {
    message.get("method").is_none()
        && message.get("id") == Some(id)
        && (message.get("result").is_some() || message.get("error").is_some())
}

/// Visible ASCII only, as the transport requires of a session id.
fn session_id_of(response: &ureq::http::Response<ureq::Body>) -> Option<HeaderValue> {
    response
        .headers()
        .get("mcp-session-id")
        .filter(|value| {
            !value.is_empty()
                && value
                    .as_bytes()
                    .iter()
                    .all(|byte| (0x21..=0x7e).contains(byte))
        })
        .cloned()
}

struct Bridge<W> {
    agent: ureq::Agent,
    target: Target,
    session: Mutex<Headers>,
    output: Mutex<W>,
    /// Set once the server ended the session. From then on every request is answered with `SESSION_GONE` without being
    /// sent, so the server never saw it and `mcp.rs` can send it once more to a new bridge.
    ended: AtomicBool,
}

impl<W: Write> Bridge<W> {
    fn write(&self, message: &Value) {
        let mut line = message.to_string();

        line.push('\n');

        let mut output = self.output.lock().unwrap();
        let _ = output
            .write_all(line.as_bytes())
            .and_then(|()| output.flush());
    }

    /// Writes what the server said to the client. Its words can echo a header (a token in an error) or the session id:
    /// that is blanked.
    /// Nor may it claim the bridge's `SESSION_GONE`, which would make `mcp.rs` send a call it already ran once more.
    fn forward(&self, message: &Value) {
        let mut message = message.clone();
        // The session id the server gave is sent on every request: it is one more secret.
        let session = self.session.lock().unwrap().id.clone();
        let mut secrets = self.target.secrets.clone();

        // Never short: `initialize` refuses one.
        if let Some(id) = session.as_ref().and_then(|id| id.to_str().ok()) {
            secrets.anywhere.push(id.to_owned());
            sort_longest_first(&mut secrets.anywhere);
        }

        // The id is the server's to match its reply by (a ping), and a cursor goes back to it as it was (`mcp.rs` sends
        // it with the next page and nowhere else): neither is blanked.
        let id = message.get("id").cloned();
        let cursor = message.pointer("/result/nextCursor").cloned();

        redact(&mut message, &secrets);

        if let (Some(id), Some(object)) = (id, message.as_object_mut()) {
            object.insert("id".to_owned(), id);
        }

        if let (Some(cursor), Some(result)) = (
            cursor,
            message
                .pointer_mut("/result")
                .and_then(Value::as_object_mut),
        ) {
            result.insert("nextCursor".to_owned(), cursor);
        }

        if let Some(text) = message.pointer_mut("/error/message") {
            if text == SESSION_GONE {
                *text = format!("{SESSION_GONE} (as the server put it)").into();
            }
        }

        self.write(&message);
    }

    fn post(
        &self,
        message: &Value,
        session: &Headers,
    ) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
        let mut request = self
            .agent
            .post(&self.target.url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json");

        for (name, value) in &self.target.headers {
            request = request.header(name, value);
        }

        if let Some(id) = &session.id {
            request = request.header("Mcp-Session-Id", id);
        }

        if let Some(version) = &session.version {
            request = request.header("MCP-Protocol-Version", version);
        }

        request.send(message.to_string())
    }

    /// One POST and its reply. Every message of the reply goes to the client as it arrives.
    fn send(&self, message: &Value, session: &Headers) -> Sent {
        let mut response = match self.post(message, session) {
            Ok(response) => response,
            Err(error) => return Sent::Failed(describe(&error)),
        };
        let status = response.status().as_u16();

        if status == 404 && session.id.is_some() {
            return Sent::SessionGone;
        }

        if !(200..300).contains(&status) {
            return Sent::Failed(format!("the MCP server answered HTTP {status}"));
        }

        let Some(id) = request_id(message) else {
            return Sent::Accepted;
        };

        // Taken before the answer is read: the server may ask something (a ping) on the stream first, and the reply to
        // it must carry the session.
        if is_initialize(message) {
            let session = session_id_of(&response);

            // A short one could not be blanked from what the server says without garbling it, wherever it appears.
            if session
                .as_ref()
                .is_some_and(|id| id.len() < MIN_REDACTED_BYTES)
            {
                return Sent::Failed(format!(
                    "the MCP server's session id is too short to keep out of the chat ({MIN_REDACTED_BYTES} characters at least)"
                ));
            }

            self.session.lock().unwrap().id = session;
        }

        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let body = response
            .body_mut()
            .with_config()
            .limit(MAX_REPLY_BYTES)
            .reader();
        let answer = if content_type.starts_with("text/event-stream") {
            self.read_events(body, id)
        } else if content_type.starts_with("application/json") {
            self.read_json(body, id)
        } else {
            Err("the MCP server sent no answer".to_owned())
        };

        match answer {
            Ok(answer) => Sent::Answered(answer),
            Err(reason) => Sent::Failed(reason),
        }
    }

    fn read_json(&self, body: impl Read, id: &Value) -> Result<Value, String> {
        let mut text = String::new();

        BufReader::new(body)
            .read_to_string(&mut text)
            .map_err(|error| read_failure(&error))?;

        match serde_json::from_str::<Value>(&text) {
            Ok(reply) if is_answer_to(&reply, id) => {
                self.forward(&reply);
                Ok(reply)
            }
            Ok(reply) if reply.is_object() => {
                Err("the MCP server answered a different request".into())
            }
            _ => Err("the MCP server's answer is not one JSON-RPC message".into()),
        }
    }

    /// Reads an event stream up to the answer to `id`, then stops reading.
    fn read_events(&self, body: impl Read, id: &Value) -> Result<Value, String> {
        let mut events = net::sse::Events::new(BufReader::new(body), STREAM_LIMITS);

        while let Some(event) = events.next_event().map_err(|error| read_failure(&error))? {
            // `event:`, `id:` and `retry:` carry nothing the client reads.
            let Ok(message) = serde_json::from_str::<Value>(&event.data) else {
                continue;
            };

            if !message.is_object() {
                continue;
            }

            // The server's own requests and notifications go to the client; of the responses, only this request's.
            if message.get("method").is_some() {
                self.forward(&message);
            } else if is_answer_to(&message, id) {
                self.forward(&message);
                return Ok(message);
            }
        }

        Err("the MCP server ended its answer early".into())
    }

    /// Relays one message from the client; a request that fails is answered with an error. `initialize` opens the
    /// session every later message carries.
    fn relay(&self, message: &Value) {
        let sent = if is_initialize(message) {
            *self.session.lock().unwrap() = Headers::default();
            self.ended.store(false, Ordering::SeqCst);

            let sent = self.send(message, &Headers::default());

            match &sent {
                Sent::Answered(answer) => self.session.lock().unwrap().version = version_of(answer),
                _ => *self.session.lock().unwrap() = Headers::default(),
            }

            sent
        } else if self.ended.load(Ordering::SeqCst) {
            Sent::SessionGone
        } else {
            let headers = self.session.lock().unwrap().clone();

            self.send(message, &headers)
        };
        let reason = match sent {
            Sent::Answered(_) | Sent::Accepted => return,
            Sent::SessionGone => {
                self.ended.store(true, Ordering::SeqCst);
                SESSION_GONE.to_owned()
            }
            Sent::Failed(reason) => reason,
        };

        match request_id(message) {
            Some(id) => self.write(&error_reply(id, &reason)),
            None => eprintln!("neore-host mcp-bridge: {reason}"),
        }
    }
}

/// The desktop app's own server, for a caller in this program: the agent, which is the same binary and so needs no bridge in
/// a process of its own (`agent/connected.rs`). It answers a request with one JSON object and keeps no session.
pub struct OwnServer {
    agent: ureq::Agent,
    target: Target,
}

impl OwnServer {
    pub fn open(url: &str, headers_file: &str) -> Result<OwnServer, String> {
        let target = parse_own_target(url, &read_headers_file(headers_file)?)?;

        Ok(OwnServer {
            agent: agent(target.timeout),
            target,
        })
    }

    fn post(&self, message: &Value) -> Result<ureq::http::Response<ureq::Body>, String> {
        let mut request = self
            .agent
            .post(&self.target.url)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json");

        for (name, value) in &self.target.headers {
            request = request.header(name, value);
        }

        request
            .send(message.to_string())
            .map_err(|error| describe(&error))
    }

    /// The `result` of a request, or its error's text.
    pub fn request(&self, message: &Value) -> Result<Value, String> {
        let mut response = self.post(message)?;

        if response.status().as_u16() != 200 {
            return Err("the session of this server has ended".into());
        }

        let mut text = String::new();

        response
            .body_mut()
            .with_config()
            .limit(MAX_REPLY_BYTES)
            .reader()
            .read_to_string(&mut text)
            .map_err(|error| read_failure(&error))?;

        let mut answer: Value = serde_json::from_str(&text)
            .map_err(|_| "the MCP server's answer is not one JSON-RPC message".to_owned())?;

        redact(&mut answer, &self.target.secrets);

        if let Some(result) = answer.get_mut("result") {
            return Ok(result.take());
        }

        Err(answer
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("the MCP server sent no answer")
            .to_owned())
    }

    /// Sends a notification; a failure has nobody to be told.
    pub fn notify(&self, message: &Value) {
        let _ = self.post(message);
    }
}

/// Relays `input` (one JSON-RPC message per line) until it ends. Requests run side by side; notifications and responses
/// are sent before the next line is read, so `notifications/initialized` always comes before the request that follows
/// it. While `initialize` runs, only responses go out: the server may ping before it answers, and waits for the reply.
pub fn run<W: Write + Send + 'static>(target: Target, mut input: impl BufRead, output: W) {
    let bridge = Arc::new(Bridge {
        agent: agent(target.timeout),
        target,
        session: Mutex::new(Headers::default()),
        output: Mutex::new(output),
        ended: AtomicBool::new(false),
    });
    let mut running: Vec<JoinHandle<()>> = Vec::new();
    let mut opening: Option<JoinHandle<()>> = None;
    let slots = Arc::new((Mutex::new(0_usize), Condvar::new()));

    loop {
        let mut line = Vec::new();

        match (&mut input)
            .take(MAX_MESSAGE_BYTES as u64 + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }

        if line.len() > MAX_MESSAGE_BYTES {
            // The rest of it is read past, never held.
            if line.last() != Some(&b'\n') && input.skip_until(b'\n').is_err() {
                break;
            }

            eprintln!(
                "neore-host mcp-bridge: skipped a message larger than {MAX_MESSAGE_BYTES} bytes"
            );
            continue;
        }

        let Ok(message) = serde_json::from_slice::<Value>(&line) else {
            eprintln!("neore-host mcp-bridge: skipped a line that is not JSON");
            continue;
        };

        if !message.is_object() {
            eprintln!("neore-host mcp-bridge: skipped a message that is not one JSON-RPC object");
            continue;
        }

        if message.get("method").is_some() {
            if let Some(handle) = opening.take() {
                drop(handle.join());
            }
        }

        if is_initialize(&message) {
            running.drain(..).for_each(|handle| drop(handle.join()));

            let bridge = bridge.clone();

            opening = Some(thread::spawn(move || bridge.relay(&message)));
            continue;
        }

        if request_id(&message).is_none() {
            bridge.relay(&message);
            continue;
        }

        // A finished worker has nothing left to join.
        running.retain(|handle| !handle.is_finished());

        if running.len() >= MAX_IN_FLIGHT + MAX_WAITING {
            if let Some(id) = request_id(&message) {
                bridge.write(&error_reply(id, "the bridge is busy with other calls"));
            }

            continue;
        }

        let (bridge, slots) = (bridge.clone(), slots.clone());

        running.push(thread::spawn(move || {
            let (taken, freed) = &*slots;

            *freed
                .wait_while(taken.lock().unwrap(), |taken| *taken >= MAX_IN_FLIGHT)
                .unwrap() += 1;
            bridge.relay(&message);
            *taken.lock().unwrap() -= 1;
            freed.notify_one();
        }));
    }

    opening
        .into_iter()
        .chain(running)
        .for_each(|handle| drop(handle.join()));
}

/// A variable's text, `None` when it is not set. One that cannot be read must not be taken as absent: the requests would go
/// out without what it says.
fn variable(name: &str) -> Result<Option<String>, String> {
    match std::env::var(name) {
        Ok(value) => Ok(Some(value)),
        Err(std::env::VarError::NotPresent) => Ok(None),
        Err(std::env::VarError::NotUnicode(_)) => Err("the headers are not valid text".into()),
    }
}

fn read_headers_file(path: &str) -> Result<String, String> {
    let mut headers = String::new();

    File::open(path)
        .and_then(|file| {
            file.take(MAX_HEADERS_FILE_BYTES)
                .read_to_string(&mut headers)
        })
        .map_err(|_| "the headers file cannot be read: its session may have ended")?;

    Ok(headers)
}

/// The target the environment names. The errors name neither the address, a header value nor the file's path.
fn target_from_environment() -> Result<Target, String> {
    let url = std::env::var(URL_VAR).unwrap_or_default();

    match (variable(HEADERS_VAR)?, variable(HEADERS_FILE_VAR)?) {
        (Some(_), Some(_)) => Err("the headers are given twice".into()),
        (headers, None) => parse_target(&url, &headers.unwrap_or_default()),
        (None, Some(path)) => parse_own_target(&url, &read_headers_file(&path)?),
    }
}

/// `neore-host mcp-bridge`, reading its target from the environment.
pub fn main() -> ExitCode {
    match target_from_environment() {
        Ok(target) => {
            run(target, io::stdin().lock(), io::stdout());
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("neore-host mcp-bridge: {error}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_host_is_blanked_where_it_stands_as_a_word() {
        let target = parse_target("http://nas/mcp", "").unwrap();
        let mut said = json!({ "text": "on nas, not canvas" });

        redact(&mut said, &target.secrets);

        assert_eq!(said["text"], "on [redacted], not canvas");
    }

    #[test]
    fn a_headers_file_is_for_a_server_on_this_computer_and_only_its_values_are_blanked() {
        let headers = &json!({ "X-Session": "planted-value-1" }).to_string();
        let target = parse_own_target("http://127.0.0.1:4100/s/1", headers).unwrap();
        let mut said = json!({ "text": "127.0.0.1:4100 got planted-value-1" });

        redact(&mut said, &target.secrets);

        assert_eq!(said["text"], "127.0.0.1:4100 got [redacted]");
        assert_eq!(target.timeout, OWN_SERVER_TIMEOUT);

        for elsewhere in [
            "http://127.0.0.1.evil.example/s/1",
            "https://127.0.0.1:4100/s/1",
            "http://nas:4100/s/1",
        ] {
            assert!(parse_own_target(elsewhere, headers).is_err(), "{elsewhere}");
        }
    }
}
