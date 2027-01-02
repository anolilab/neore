//! What the agent asks of a model provider, in neither provider's own terms, and the HTTP both of them share.

use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use serde_json::{json, Value};

use super::retry;
use crate::net;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Text(String),
    /// The model's reasoning, kept as it was sent (with its signature) and passed back unchanged beside a tool call.
    Thinking {
        text: String,
        signature: String,
    },
    RedactedThinking {
        data: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        id: String,
        content: String,
        is_error: bool,
    },
}

impl Block {
    /// The block as a recording and a saved session hold it. One codec for both, so a new kind of block is added once.
    pub fn to_json(&self) -> Value {
        match self {
            Block::Text(text) => json!({ "type": "text", "text": text }),
            Block::Thinking { text, signature } => {
                json!({ "type": "thinking", "text": text, "signature": signature })
            }
            Block::RedactedThinking { data } => {
                json!({ "type": "redacted_thinking", "data": data })
            }
            Block::ToolUse { id, name, input } => {
                json!({ "type": "tool_use", "id": id, "name": name, "input": input })
            }
            Block::ToolResult {
                id,
                content,
                is_error,
            } => {
                json!({ "type": "tool_result", "id": id, "content": content, "is_error": is_error })
            }
        }
    }

    /// The block [`Block::to_json`] made, or `None` for anything else.
    pub fn from_json(value: &Value) -> Option<Block> {
        let text = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);

        Some(match value.get("type")?.as_str()? {
            "text" => Block::Text(text("text")?),
            "thinking" => Block::Thinking {
                text: text("text")?,
                signature: text("signature")?,
            },
            "redacted_thinking" => Block::RedactedThinking {
                data: text("data")?,
            },
            "tool_use" => Block::ToolUse {
                id: text("id")?,
                name: text("name")?,
                input: value.get("input")?.clone(),
            },
            "tool_result" => Block::ToolResult {
                id: text("id")?,
                content: text("content")?,
                is_error: value.get("is_error")?.as_bool()?,
            },
            _ => return None,
        })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    pub role: Role,
    pub blocks: Vec<Block>,
}

impl Message {
    pub fn to_json(&self) -> Value {
        json!({
            "role": if self.role == Role::User { "user" } else { "assistant" },
            "blocks": self.blocks.iter().map(Block::to_json).collect::<Vec<_>>(),
        })
    }

    /// The message [`Message::to_json`] made; a block it does not know is left out.
    pub fn from_json(value: &Value) -> Option<Message> {
        let role = match value.get("role")?.as_str()? {
            "user" => Role::User,
            "assistant" => Role::Assistant,
            _ => return None,
        };
        let blocks = value
            .get("blocks")?
            .as_array()?
            .iter()
            .filter_map(Block::from_json)
            .collect();

        Some(Message { role, blocks })
    }
}

/// A tool as the model sees it.
#[derive(Clone, Debug)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub schema: Value,
}

/// How hard the model should reason. `Default` sends nothing, which every model accepts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effort {
    Default,
    Low,
    Medium,
    High,
}

impl Effort {
    pub const ALL: [Effort; 4] = [Effort::Default, Effort::Low, Effort::Medium, Effort::High];

    pub fn id(self) -> &'static str {
        match self {
            Effort::Default => "default",
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
        }
    }

    pub fn parse(id: &str) -> Option<Effort> {
        Effort::ALL.into_iter().find(|effort| effort.id() == id)
    }
}

/// One model call.
#[derive(Clone, Debug)]
pub struct Request {
    pub model: String,
    pub system: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolSpec>,
    pub effort: Effort,
    pub max_tokens: u32,
    /// Mark the stable prefix for the provider's prompt cache (arm `s3a`). Only a provider that has markers uses it.
    pub cache: bool,
}

/// What a stream shows while it runs.
#[derive(Debug)]
pub enum Delta {
    /// An event arrived, whatever it held (a keep-alive too): the stream is alive.
    Alive,
    Text(String),
    Thought(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Stop {
    End,
    ToolUse,
    /// The output limit cut the reply off.
    Length,
}

#[derive(Clone, Debug, Default)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// The arguments as the model wrote them: they may not be JSON.
    pub raw: String,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Usage {
    /// The whole request in tokens, what the provider read from its cache and wrote to it included.
    pub input: u64,
    pub output: u64,
    /// Of `input`, the tokens read from the provider's prompt cache.
    pub cache_read: u64,
    /// Of `input`, the tokens written to the provider's prompt cache.
    pub cache_creation: u64,
    /// US dollars this call was charged, when the provider says so: finite and never below zero.
    pub cost: Option<f64>,
}

/// US dollars per token for what a provider's prompt cache serves and takes, each `None` where it is not known.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CachePrice {
    pub read: Option<f64>,
    pub write: Option<f64>,
}

#[derive(Clone, Debug)]
pub struct Completion {
    pub text: String,
    /// Thinking blocks, in the order the model wrote them.
    pub thinking: Vec<Block>,
    pub tool_calls: Vec<ToolCall>,
    pub stop: Stop,
    /// The provider ended the reply the normal way (`end_turn`, `stop_sequence`, `stop`). `stop` folds a refusal, a filter
    /// and a full context into `End`, which a turn treats as an end; a summary must not.
    pub clean_end: bool,
    pub usage: Usage,
}

/// Whether a provider's own reason for ending a reply is a normal end.
pub fn normal_end(reason: &str) -> bool {
    matches!(reason, "end_turn" | "stop_sequence" | "stop")
}

impl Completion {
    /// No text and no tool call: not a reply.
    pub fn is_empty(&self) -> bool {
        self.text.trim().is_empty() && self.tool_calls.is_empty()
    }
}

#[derive(Debug)]
pub enum ProviderError {
    /// Worth asking again after a pause: a busy server, a dropped connection, a stream that stalled.
    Transient(String),
    /// A 429 or 503 that said how long to wait (`retry.rs`): asked again after that wait if it is not over `retry::MAX_WAIT`,
    /// else reported.
    Throttled {
        message: String,
        wait: Duration,
    },
    /// The request was larger than the model's context.
    ContextTooLong(String),
    /// The provider answered the request with this HTTP status and refused it. The status is data: a caller that treats one
    /// status as more than a failed turn (a key that no longer works) reads it, never the words. `code` is the body's own
    /// `error.code` when it is a short word.
    Refused {
        status: u16,
        code: Option<String>,
        message: String,
    },
    /// The provider refused the text of the request itself and will refuse it again whenever it is sent.
    Blocked(String),
    Fatal(String),
}

impl ProviderError {
    /// The words of the failure, whatever kind it was.
    pub fn into_message(self) -> String {
        let (ProviderError::Transient(message)
        | ProviderError::Throttled { message, .. }
        | ProviderError::ContextTooLong(message)
        | ProviderError::Blocked(message)
        | ProviderError::Refused { message, .. }
        | ProviderError::Fatal(message)) = self;

        message
    }
}

/// A model a provider offers.
#[derive(Clone, Debug)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub context: Option<u64>,
    /// US dollars per token, input and output, only when the provider's own list says so.
    pub price: Option<(f64, f64)>,
    /// What its prompt cache costs, from the same list.
    pub cache_price: CachePrice,
}

pub trait Provider: Send + Sync {
    /// The short name a model id starts with (`anthropic:claude-…`).
    fn name(&self) -> &'static str;

    /// Streams one reply. `abort` is set when nobody is waiting for it any more. `emit` is called as the reply arrives.
    fn stream(
        &self,
        request: &Request,
        abort: &AtomicBool,
        emit: &mut dyn FnMut(Delta),
    ) -> Result<Completion, ProviderError>;

    /// The provider's own list of models. An `Err` is reported to the person only as "no list"; a typed id still works.
    fn list_models(&self) -> Result<Vec<ModelInfo>, String>;

    /// Whether the provider takes the reasoning effort the person picks. One that does not is not offered the option and is
    /// never sent the field.
    fn has_effort(&self) -> bool {
        true
    }
}

/// The longest an error body is read, and the longest a message made from it is.
const ERROR_BODY_BYTES: u64 = 64 * 1024;
const MESSAGE_CHARS: usize = 300;

/// How long a provider waits at each stage.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub connect: Duration,
    /// Between two reads of the body (a stream that stalls).
    pub read: Duration,
    /// The whole call.
    pub total: Duration,
}

impl From<Limits> for net::Timeouts {
    fn from(limits: Limits) -> net::Timeouts {
        net::Timeouts {
            connect: limits.connect,
            read: Some(limits.read),
            total: limits.total,
        }
    }
}

/// What the person's provider is called in every message.
const SUBJECT: &str = "the model";

/// The one client of the agent: no proxy yet (a proxy variable would route the key through an address nobody chose for
/// it), and no redirect (it would carry the key to another host).
pub fn http_agent(limits: Limits) -> ureq::Agent {
    net::agent(limits.into())
}

/// What one reply stream may hold: a line of a provider is far below it.
const STREAM_LIMITS: net::sse::Limits = net::sse::Limits {
    line: 8 * 1024 * 1024,
    event: 8 * 1024 * 1024,
    stream: 256 * 1024 * 1024,
};

/// A line of a provider's own words, safe to show: without control characters, the key or more than a few hundred
/// characters. The key is taken out before the cut, so a cut cannot leave half of it.
pub fn clean_text(text: &str, secrets: &[&str]) -> String {
    let mut text: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();

    for secret in secrets.iter().filter(|secret| secret.len() >= 4) {
        text = text.replace(secret, "[key]");
    }

    text.chars()
        .take(MESSAGE_CHARS)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// The message of a provider's error body: only its `error.message`. The body itself is never passed on.
pub fn clean_message(body: &str, secrets: &[&str]) -> String {
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);

    clean_text(
        value
            .pointer("/error/message")
            .or_else(|| value.get("message"))
            .or_else(|| value.get("error"))
            .and_then(Value::as_str)
            .unwrap_or(""),
        secrets,
    )
}

const CONTEXT_MARKERS: [&str; 7] = [
    "prompt is too long",
    "context_length_exceeded",
    "context length",
    "context window",
    "too many tokens",
    "maximum context",
    "request too large",
];

fn names_a_long_context(lower: &str) -> bool {
    CONTEXT_MARKERS.iter().any(|marker| lower.contains(marker))
}

/// What an error that arrives inside a stream that began with a success means for the turn. A server that is busy says
/// so the same way after a 200 as with a 429.
pub fn classify_stream_error(kind: &str, message: &str) -> ProviderError {
    const BUSY: [&str; 8] = [
        "overloaded_error",
        "overloaded",
        "rate_limit_error",
        "rate_limit_exceeded",
        "api_error",
        "server_error",
        "service_unavailable",
        "timeout",
    ];
    let detail = if message.is_empty() {
        String::new()
    } else {
        format!(": {message}")
    };

    if names_a_long_context(&message.to_lowercase()) {
        ProviderError::ContextTooLong(format!(
            "the conversation is too long for the model{detail}"
        ))
    } else if BUSY.contains(&kind) {
        ProviderError::Transient(format!("the model is busy{detail}"))
    } else {
        ProviderError::Fatal(format!("the provider stopped the reply{detail}"))
    }
}

/// [`classify_asked`] for an answer that asked for no wait.
#[cfg(test)]
pub fn classify(status: u16, body: &str, secrets: &[&str]) -> ProviderError {
    classify_asked(status, body, secrets, None)
}

/// [`classify`] for an answer whose headers said how long to wait (`retry::hint`). Only a 429 or a 503 is read so: every
/// other status means what it did.
pub fn classify_asked(
    status: u16,
    body: &str,
    secrets: &[&str],
    asked: Option<Duration>,
) -> ProviderError {
    let message = clean_message(body, secrets);
    let lower = format!("{body} {message}").to_lowercase();
    let detail = if message.is_empty() {
        String::new()
    } else {
        format!(": {message}")
    };

    if matches!(status, 400 | 413) && names_a_long_context(&lower) {
        return ProviderError::ContextTooLong(format!(
            "the conversation is too long for the model{detail}"
        ));
    }

    if let (429 | 503, Some(wait)) = (status, asked) {
        return ProviderError::Throttled {
            message: format!("the model is busy (HTTP {status}){detail}"),
            wait,
        };
    }

    let refused = |message: String| ProviderError::Refused {
        status,
        code: error_code(body),
        message,
    };

    match status {
        401 | 403 => refused(format!(
            "the provider refused the key (HTTP {status}){detail}"
        )),
        408 | 409 | 425 | 429 | 500..=599 => {
            ProviderError::Transient(format!("the model is busy (HTTP {status}){detail}"))
        }
        _ => refused(format!(
            "the provider rejected the request (HTTP {status}){detail}"
        )),
    }
}

/// The body's `error.code`, when it is a short word of lower-case letters, digits and `_`: a name, never free text.
fn error_code(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    let code = value.pointer("/error/code")?.as_str()?;

    (!code.is_empty()
        && code.len() <= 64
        && code
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'))
    .then(|| code.to_owned())
}

/// Sends one request and returns the body of a success, or the classified failure.
pub fn send(
    request: ureq::RequestBuilder<ureq::typestate::WithBody>,
    body: &Value,
    secrets: &[&str],
) -> Result<Box<dyn Read + Send + Sync>, ProviderError> {
    let response = request
        .header("content-type", "application/json")
        .send(body.to_string())
        .map_err(|error| {
            let message = net::describe(&error, SUBJECT);

            // A certificate that is not accepted is not accepted on the next try either.
            if net::is_certificate(&error) {
                ProviderError::Fatal(message)
            } else {
                ProviderError::Transient(message)
            }
        })?;
    let status = response.status().as_u16();
    let asked = if matches!(status, 429 | 503) {
        retry::hint(
            response
                .headers()
                .iter()
                .filter_map(|(name, value)| Some((name.as_str(), value.to_str().ok()?))),
            SystemTime::now(),
        )
    } else {
        None
    };
    let mut reader = response.into_body().into_reader();

    if (200..300).contains(&status) {
        return Ok(Box::new(reader));
    }

    let mut text = String::new();
    let _ = (&mut reader)
        .take(ERROR_BODY_BYTES)
        .read_to_string(&mut text);

    Err(classify_asked(status, &text, secrets, asked))
}

/// The JSON body of a list-models answer: a success, and no more than a few megabytes.
pub fn list_body(mut response: ureq::http::Response<ureq::Body>) -> Result<Value, String> {
    if !response.status().is_success() {
        return Err(format!(
            "the provider answered HTTP {}",
            response.status().as_u16()
        ));
    }

    let text = response
        .body_mut()
        .with_config()
        .limit(4 * 1024 * 1024)
        .read_to_string()
        .map_err(|_| "the list could not be read".to_owned())?;

    serde_json::from_str(&text).map_err(|_| "the list was not JSON".to_owned())
}

/// A read that failed in the middle of a stream.
fn read_error(error: &std::io::Error) -> ProviderError {
    let message = net::read_failure(error, SUBJECT);

    // The stream's own limits (`net::sse::Limits`) are not a dropped connection: asking again gets the same stream.
    if error.kind() == std::io::ErrorKind::InvalidData {
        ProviderError::Fatal(message)
    } else {
        ProviderError::Transient(message)
    }
}

/// The reply that ended before it said it was over.
pub fn incomplete() -> ProviderError {
    ProviderError::Transient("the model's reply ended before it was complete".into())
}

/// Reads the events of a reply and gives each one's JSON to `on_event`, until the stream ends (or says `[DONE]`). What
/// both providers do the same is here: the abort check, the signal that the stream is alive, an event that is not JSON
/// skipped, and an error inside the stream classified. An event that is an error never reaches `on_event`.
pub fn stream_events(
    body: impl Read,
    abort: &AtomicBool,
    secrets: &[&str],
    emit: &mut dyn FnMut(Delta),
    mut on_event: impl FnMut(&Value, &mut dyn FnMut(Delta)) -> Result<(), ProviderError>,
) -> Result<(), ProviderError> {
    let mut events = net::sse::Events::new(std::io::BufReader::new(body), STREAM_LIMITS);

    loop {
        if abort.load(Ordering::Relaxed) {
            return Err(ProviderError::Fatal("the call was abandoned".into()));
        }

        let Some(event) = events.next_event().map_err(|error| read_error(&error))? else {
            return Ok(());
        };

        emit(Delta::Alive);

        if event.data.trim() == "[DONE]" {
            return Ok(());
        }

        let Ok(data) = serde_json::from_str::<Value>(&event.data) else {
            continue;
        };

        if let Some(error) = data.get("error").filter(|error| error.is_object()) {
            let text = |key: &str| error.get(key).and_then(Value::as_str);

            return Err(classify_stream_error(
                text("type").or_else(|| text("code")).unwrap_or(""),
                &clean_text(text("message").unwrap_or(""), secrets),
            ));
        }

        on_event(&data, emit)?;
    }
}

/// The models of a provider's list: its `data` array, each entry read by `entry`.
pub fn fetch_models(
    agent: &ureq::Agent,
    url: &str,
    headers: &[(&str, String)],
    entry: impl Fn(&Value) -> Option<ModelInfo>,
) -> Result<Vec<ModelInfo>, String> {
    let mut call = agent.get(url);

    for (name, value) in headers {
        call = call.header(*name, value);
    }

    let response = call
        .call()
        .map_err(|_| "the list could not be fetched".to_owned())?;
    let body = list_body(response)?;

    Ok(body
        .get("data")
        .and_then(Value::as_array)
        .map(|models| models.iter().filter_map(&entry).collect())
        .unwrap_or_default())
}

/// A base URL the agent will send a key to: http or https, no user name or password, nothing after the path.
pub fn check_base_url(url: &str) -> Result<String, String> {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or("a base URL must start with http:// or https://")?;
    let authority = rest.split('/').next().unwrap_or("");

    if authority.is_empty()
        || authority.contains('@')
        || url.contains(['?', '#'])
        || url.chars().any(char::is_whitespace)
    {
        return Err("a base URL has no user name, password, query or fragment".into());
    }

    Ok(url.trim_end_matches('/').to_owned())
}

/// A conversation of `pairs` tool calls with a reasoning block, an error result and a closing exchange: what the request
/// tests of both providers and of the context management send.
#[cfg(test)]
pub(super) fn long_conversation(pairs: usize, result: &str) -> Vec<Message> {
    let mut messages = vec![Message {
        role: Role::User,
        blocks: vec![Block::Text("fix the tests".into())],
    }];

    for index in 0..pairs {
        let mut blocks = vec![];

        if index == 0 {
            blocks.push(Block::Thinking {
                text: "look first".into(),
                signature: "sig".into(),
            });
        }

        blocks.push(Block::Text(format!("step {index}")));
        blocks.push(Block::ToolUse {
            id: format!("call{index}"),
            name: "read_file".into(),
            input: serde_json::json!({ "path": format!("src/f{index}.rs") }),
        });
        messages.push(Message {
            role: Role::Assistant,
            blocks,
        });
        messages.push(Message {
            role: Role::User,
            blocks: vec![Block::ToolResult {
                id: format!("call{index}"),
                content: result.to_owned(),
                is_error: index == 1,
            }],
        });
    }

    messages.push(Message {
        role: Role::Assistant,
        blocks: vec![Block::Text("done".into())],
    });
    messages.push(Message {
        role: Role::User,
        blocks: vec![Block::Text("thanks, now the docs".into())],
    });

    messages
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_error_body_is_reduced_to_its_message_without_the_key() {
        let body = r#"{"error":{"message":"bad key sk-secret-123\n here"}}"#;

        assert_eq!(
            clean_message(body, &["sk-secret-123"]),
            "bad key [key]  here"
        );
        assert_eq!(clean_message("<html>secret</html>", &[]), "");
    }

    #[test]
    fn a_key_the_cut_would_have_split_is_taken_out_whole() {
        // The key starts a few characters before the cut at MESSAGE_CHARS.
        let body = serde_json::json!({
            "error": { "message": format!("{}sk-secret-123456 and more", "x".repeat(MESSAGE_CHARS - 4)) }
        })
        .to_string();
        let message = clean_message(&body, &["sk-secret-123456"]);

        assert!(
            !message.contains("sk-"),
            "a piece of the key is left: {message}"
        );
        assert!(message.starts_with("xxxx"));
    }

    #[test]
    fn only_a_normal_end_is_a_clean_one() {
        for reason in ["end_turn", "stop_sequence", "stop"] {
            assert!(normal_end(reason), "{reason}");
        }

        for reason in [
            "refusal",
            "model_context_window_exceeded",
            "content_filter",
            "max_tokens",
            "length",
            "tool_use",
            "tool_calls",
            "pause_turn",
        ] {
            assert!(!normal_end(reason), "{reason}");
        }
    }

    #[test]
    fn statuses_are_sorted_by_what_to_do_next() {
        assert!(matches!(
            classify(429, "", &[]),
            ProviderError::Transient(_)
        ));
        assert!(matches!(
            classify(529, "", &[]),
            ProviderError::Transient(_)
        ));
        // A refusal carries its status as data, and the body's own error code when it is a short word.
        assert!(matches!(
            classify(401, "", &[]),
            ProviderError::Refused {
                status: 401,
                code: None,
                ..
            }
        ));
        assert!(matches!(
            classify(400, "", &[]),
            ProviderError::Refused { status: 400, .. }
        ));
        assert!(matches!(
            classify(400, r#"{"error":{"code":"pii_detected","message":"x"}}"#, &[]),
            ProviderError::Refused { status: 400, code: Some(code), .. } if code == "pii_detected"
        ));
        // Free text is not a code.
        assert!(matches!(
            classify(400, r#"{"error":{"code":"Not a code (HTTP 403)"}}"#, &[]),
            ProviderError::Refused { code: None, .. }
        ));
        assert!(matches!(
            classify(
                400,
                r#"{"error":{"message":"prompt is too long: 300000 tokens"}}"#,
                &[]
            ),
            ProviderError::ContextTooLong(_)
        ));
    }

    #[test]
    fn only_a_429_and_a_503_that_asked_for_a_wait_are_throttled() {
        let asked = Some(Duration::from_secs(30));

        for status in [429, 503] {
            assert!(matches!(
                classify_asked(status, "", &[], asked),
                ProviderError::Throttled { wait, .. } if wait == Duration::from_secs(30)
            ));
            assert!(matches!(
                classify_asked(status, "", &[], None),
                ProviderError::Transient(_)
            ));
        }

        // Any other status keeps its meaning, a header or not.
        for status in [408, 409, 425, 500, 502, 529] {
            assert!(matches!(
                classify_asked(status, "", &[], asked),
                ProviderError::Transient(_)
            ));
        }

        for status in [400, 401, 403, 404, 422] {
            assert!(matches!(
                classify_asked(status, "", &[], asked),
                ProviderError::Refused { .. }
            ));
        }

        assert!(matches!(
            classify_asked(
                400,
                r#"{"error":{"message":"prompt is too long"}}"#,
                &[],
                asked
            ),
            ProviderError::ContextTooLong(_)
        ));
        assert_eq!(
            classify_asked(429, r#"{"error":{"message":"slow down"}}"#, &[], asked).into_message(),
            "the model is busy (HTTP 429): slow down"
        );
    }

    #[test]
    fn a_base_url_with_a_login_is_refused() {
        assert!(check_base_url("https://user:pw@host/v1").is_err());
        assert!(check_base_url("ftp://host").is_err());
        assert!(check_base_url("http://127.0.0.1:1234/v1?x=1").is_err());
        assert_eq!(
            check_base_url("http://127.0.0.1:1234/v1/").unwrap(),
            "http://127.0.0.1:1234/v1"
        );
    }
}
